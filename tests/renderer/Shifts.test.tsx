import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import boardStyles from '../../src/renderer/board/Board.module.css'
import { createFixtureBridge, sampleSeed, withShiftsPreview } from '../../src/renderer/fixtures/orbit.fixture'
import type { FixtureSeed, FixtureShiftRun, FixtureShifts } from '../../src/renderer/fixtures/orbit.fixture'
import { FOLDER_KEY } from '../../src/renderer/composer/StartComposer'
import { Shifts, type ShiftsProps } from '../../src/renderer/shifts/Shifts'
import { findRun, useShiftsState } from '../../src/renderer/shifts/useShifts'
import { runDay } from '../../src/renderer/shifts/words'
import { setDiscovered } from '../../src/shared/models'
import { SHIFT_SETTINGS_KEY } from '../../src/shared/shifts'
import type { OrbitBridge } from '../../src/shared/types'
import { dt } from './helpers'

const SETTLED = { 'agent.preferred': 'claude' }
const NOW = Date.parse('2026-12-10T20:00:00.000Z')
const LEDGER = '/Users/you/work/ledger'

/** The preview's shifts: Night shift (3), Docs pass (2), Queued (1), the Audit log run going, two past runs. */
const preview = (): FixtureShifts => withShiftsPreview({}, null).shifts!

type RunItem = FixtureShiftRun['items'][number]

/** A run item as main keeps it, settled unless said. */
const runItem = (id: string, task: string, over: Partial<RunItem>): RunItem => ({
  id,
  task,
  folder: LEDGER,
  model: null,
  effort: null,
  sourceRunId: null,
  phase: 'done',
  phaseDetail: null,
  runId: `run-${id}`,
  check: null,
  changes: null,
  summary: null,
  ...over,
})

/** A Night shift run of five, four done and one waiting on the user, stored with the one waiting last. */
const fiveRun: FixtureShiftRun = {
  id: 'run-five',
  name: 'Night shift',
  kind: 'night',
  startedAt: '2026-12-10T12:00:00.000Z',
  finishedAt: '2026-12-10T14:00:00.000Z',
  stopped: false,
  items: [
    runItem('a', 'Stream the export', {
      check: { command: 'pnpm test', result: 'passed', detail: '43 tests passed' },
      changes: { files: 3, added: 40, removed: 12 },
      summary: 'Rows stream now.\nA 50k-row test covers it.',
    }),
    // Never started a session (it was stopped first, say): nothing to open.
    runItem('b', 'Tidy the copy', { changes: { files: 0, added: 0, removed: 0 }, runId: null }),
    runItem('c', 'Rename the columns', {}),
    runItem('d', 'Add the index', {}),
    runItem('e', 'Keep archived rows', { phase: 'needs_you', phaseDetail: 'Asks how archived rows count toward the totals' }),
  ],
}

/** A seed holding these shifts, with the settings given. */
const seedWith = (shifts: FixtureShifts, settings: Record<string, string> = {}): FixtureSeed => ({ settings: { ...SETTLED, ...settings }, shifts })

/** The page on a fixture bridge, its run pick kept as App keeps it, the open callbacks spied; `prepare` sees the bridge before the page reads it. */
function showPage(seed: FixtureSeed = seedWith(preview()), runId?: string, prepare?: (bridge: OrbitBridge) => void, focus?: ShiftsProps['focus']) {
  const bridge = createFixtureBridge(seed)
  prepare?.(bridge)
  const onOpenSession = vi.fn()
  const onOpenSettings = vi.fn()
  const onSelectRun = vi.fn()
  function Page() {
    const state = useShiftsState(bridge)
    const [picked, setPicked] = useState(runId)
    return (
      <Shifts
        bridge={bridge}
        state={state}
        selectedRunId={picked}
        focus={focus}
        now={NOW}
        onSelectRun={(id) => {
          onSelectRun(id)
          setPicked(id)
        }}
        onOpenSession={onOpenSession}
        onOpenSettings={onOpenSettings}
      />
    )
  }
  render(<Page />)
  return { bridge, onOpenSession, onOpenSettings, onSelectRun }
}

/** Spies every shifts method, still calling the fixture's. */
const spyShifts = (bridge: OrbitBridge) => ({
  group: vi.spyOn(bridge.shifts, 'group'),
  move: vi.spyOn(bridge.shifts, 'move'),
  start: vi.spyOn(bridge.shifts, 'start'),
  stop: vi.spyOn(bridge.shifts, 'stop'),
  update: vi.spyOn(bridge.shifts, 'update'),
  remove: vi.spyOn(bridge.shifts, 'remove'),
  add: vi.spyOn(bridge.shifts, 'add'),
})

const groupCards = () => screen.getByRole('list', { name: 'Shift groups' })
const groupCard = (name: string) => within(groupCards()).getByRole('listitem', { name })
const queued = () => screen.getByRole('region', { name: 'Queued' })
const rowOf = (task: string) => screen.getByRole('listitem', { name: task })
const rowNames = (scope: HTMLElement, list: string) => within(within(scope).getByRole('list', { name: list })).getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))

/** Drags `from` and drops it on `to`, as the pointer would: over, then the drop, then the drag's end. */
const dragOnto = async (from: HTMLElement, to: HTMLElement) => {
  const dataTransfer = dt()
  fireEvent.dragStart(from, { dataTransfer })
  fireEvent.dragOver(to, { dataTransfer })
  await act(async () => fireEvent.drop(to, { dataTransfer }))
  fireEvent.dragEnd(from, { dataTransfer })
}

describe('the Shifts page', () => {
  it('reveals a shift group by its durable key without starting it', async () => {
    const shifts = preview()
    const group = shifts.groups.find(g => g.name === 'Docs pass')!
    const { bridge } = showPage(seedWith(shifts), undefined, undefined, { key: `shift:${group.id}` })
    const start = vi.spyOn(bridge.shifts, 'start')
    await screen.findByRole('list', { name: 'Shift groups' })
    await waitFor(() => expect(groupCard(group.name)).toHaveAttribute('data-flash'))
    expect(within(groupCard(group.name)).getByRole('button', { name: 'Linked work' })).toBeInTheDocument()
    expect(start).not.toHaveBeenCalled()
  })

  it('lists what runs now, Night shift first, then the groups, Queued and Past, under when Night shift runs', async () => {
    const { onOpenSettings } = showPage()
    await screen.findByRole('list', { name: 'Shift groups' })
    expect(screen.getByRole('heading', { level: 1, name: 'Shifts' })).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: 'Night shift · 1:00 AM, every day' }))
    expect(onOpenSettings).toHaveBeenCalledTimes(1)

    const running = screen.getByRole('region', { name: 'Running' })
    const audit = within(running).getByRole('listitem', { name: 'Audit log' })
    expect(within(audit).getByText(/^Audit log · started .* · 1 of 3 done$/)).toBeInTheDocument()
    expect(rowNames(audit, 'Items in Audit log')).toEqual([
      'Done: Rename the audit log columns to match the API',
      'Working: Add cursor pagination to the audit log API',
      'Waiting: Add an index for the audit log’s date queries',
    ])

    expect(within(groupCards()).getAllByRole('listitem', { name: /^(Night shift|Docs pass)$/ }).map((li) => li.getAttribute('aria-label'))).toEqual(['Night shift', 'Docs pass'])
    expect(rowNames(groupCard('Night shift'), 'Waiting in Night shift')).toEqual([
      'Fix the flaky sweep test',
      'Decide how archived rows count toward totals and update the export',
      'Tidy the settings page copy',
    ])
    expect(within(groupCard('Night shift')).getByLabelText('3 waiting')).toBeInTheDocument()
    expect(within(groupCard('Night shift')).getByRole('button', { name: 'Start now' })).toBeEnabled()
    expect(rowNames(groupCard('Docs pass'), 'Waiting in Docs pass')).toEqual(['Rewrite the README’s setup section', 'Document the export API’s new status column'])
    expect(within(groupCard('Docs pass')).getByRole('button', { name: 'Start' })).toBeEnabled()

    // An item's facts: a model of its own, its check, its folder.
    const flaky = rowOf('Fix the flaky sweep test')
    expect(within(flaky).getByRole('img', { name: 'Check: pnpm vitest run tests/sweep' })).toBeInTheDocument()
    expect(within(flaky).getByText('ledger')).toBeInTheDocument()
    expect(within(rowOf('Tidy the settings page copy')).getByText(/GPT-6.2 Sol/)).toBeInTheDocument()

    expect(within(queued()).getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual(['Investigate why search slows down on big ledgers'])
    const past = screen.getByRole('region', { name: 'Past' })
    const runs = preview().runs
    expect(within(past).getAllByRole('button', { name: /\bdone\b/ }).map((b) => b.textContent)).toEqual([
      `${runDay(runs[1]!)} · Night shift · 2 of 4 done · 2 need you`,
      `${runDay(runs[2]!)} · Release prep · 1 of 2 done`,
    ])
  })

  it('says Night shift is off with no day on, and an empty Night shift says what dropping on it does', async () => {
    showPage(seedWith({ groups: [], items: [], runs: [] }, { [SHIFT_SETTINGS_KEY]: JSON.stringify({ nightDays: [] }) }))
    expect(await screen.findByRole('button', { name: 'Night shift is off' })).toBeInTheDocument()
    expect(within(groupCard('Night shift')).getByText('Drop work here to run it tonight')).toBeInTheDocument()
    expect(within(groupCard('Night shift')).getByRole('button', { name: 'Start now' })).toBeDisabled()
    expect(screen.queryByRole('region', { name: 'Running' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Past' })).toBeNull()
    expect(within(queued()).getByText(/Nothing queued/)).toBeInTheDocument()
  })

  it('an item dropped on a Queued item makes a group of the two, whose name opens for editing', async () => {
    const { bridge } = showPage()
    const spy = spyShifts(bridge)
    await screen.findByRole('list', { name: 'Shift groups' })
    await dragOnto(rowOf('Fix the flaky sweep test'), rowOf('Investigate why search slows down on big ledgers'))
    expect(spy.group).toHaveBeenCalledExactlyOnceWith('New group', ['item-search', 'item-flaky'])
    expect(spy.move).not.toHaveBeenCalled()
    const name = await within(await waitFor(() => groupCard('New group'))).findByRole('textbox', { name: 'Group name' })
    expect(name).toHaveValue('New group')
    fireEvent.change(name, { target: { value: 'Search' } })
    fireEvent.keyDown(name, { key: 'Enter' })
    await waitFor(() => expect(groupCard('Search')).toBeInTheDocument())
    expect(rowNames(groupCard('Search'), 'Waiting in Search')).toEqual(['Fix the flaky sweep test', 'Investigate why search slows down on big ledgers'])
  })

  it('an item dropped on a group card, or on an item in one, joins that group; one dropped on Queued leaves its group', async () => {
    const { bridge } = showPage()
    const spy = spyShifts(bridge)
    await screen.findByRole('list', { name: 'Shift groups' })
    await dragOnto(rowOf('Investigate why search slows down on big ledgers'), groupCard('Docs pass'))
    expect(spy.move).toHaveBeenLastCalledWith('item-search', 'group-docs')
    await waitFor(() => expect(rowNames(groupCard('Docs pass'), 'Waiting in Docs pass')).toContain('Investigate why search slows down on big ledgers'))
    // Dropped on an item inside a card: the card takes it.
    await dragOnto(rowOf('Fix the flaky sweep test'), rowOf('Rewrite the README’s setup section'))
    expect(spy.move).toHaveBeenLastCalledWith('item-flaky', 'group-docs')
    await dragOnto(rowOf('Tidy the settings page copy'), queued())
    expect(spy.move).toHaveBeenLastCalledWith('item-settings', null)
    await waitFor(() => expect(within(queued()).getByRole('listitem', { name: 'Tidy the settings page copy' })).toBeInTheDocument())
    expect(spy.group).not.toHaveBeenCalled()
  })

  it('a drop that changes nothing is refused: its target does not light and nothing is called', async () => {
    const { bridge } = showPage()
    const spy = spyShifts(bridge)
    await screen.findByRole('list', { name: 'Shift groups' })
    const dataTransfer = dt()
    // Onto its own group.
    fireEvent.dragStart(rowOf('Fix the flaky sweep test'), { dataTransfer })
    fireEvent.dragOver(groupCard('Night shift'), { dataTransfer })
    expect(groupCard('Night shift').className).not.toContain(boardStyles.dropTarget)
    await act(async () => fireEvent.drop(groupCard('Night shift'), { dataTransfer }))
    fireEvent.dragEnd(rowOf('Fix the flaky sweep test'), { dataTransfer })
    // A Queued item onto Queued.
    const again = dt()
    fireEvent.dragStart(rowOf('Investigate why search slows down on big ledgers'), { dataTransfer: again })
    fireEvent.dragOver(queued(), { dataTransfer: again })
    expect(queued().className).not.toContain(boardStyles.dropSpace)
    await act(async () => fireEvent.drop(queued(), { dataTransfer: again }))
    fireEvent.dragEnd(rowOf('Investigate why search slows down on big ledgers'), { dataTransfer: again })
    expect(spy.move).not.toHaveBeenCalled()
    expect(spy.group).not.toHaveBeenCalled()
  })

  it('a lit target says where the item would go', async () => {
    showPage()
    await screen.findByRole('list', { name: 'Shift groups' })
    const dataTransfer = dt()
    fireEvent.dragStart(rowOf('Fix the flaky sweep test'), { dataTransfer })
    fireEvent.dragOver(groupCard('Docs pass'), { dataTransfer })
    expect(groupCard('Docs pass').className).toContain(boardStyles.dropTarget)
    fireEvent.dragEnd(rowOf('Fix the flaky sweep test'), { dataTransfer })
    expect(groupCard('Docs pass').className).not.toContain(boardStyles.dropTarget)
  })

  it('a waiting item macOS keeps out of its folder says so in place of Waiting, all of it on hover', async () => {
    const access = 'Waiting for macOS to let Orbit into its folder: open a session there once while you are here'
    const going: FixtureShiftRun = {
      ...fiveRun,
      id: 'run-going',
      name: 'Press kit',
      kind: 'custom',
      finishedAt: null,
      items: [
        runItem('p', 'Update the press kit screenshots', { phase: 'waiting', phaseDetail: access, runId: null }),
        runItem('q', 'Add the index', { phase: 'waiting', runId: null }),
      ],
    }
    showPage(seedWith({ groups: [], items: [], runs: [going] }))
    const running = await screen.findByRole('region', { name: 'Running' })
    const blocked = within(running).getByRole('listitem', { name: 'Waiting: Update the press kit screenshots' })
    expect(within(blocked).getByText(access)).toHaveAttribute('title', access)
    expect(within(blocked).queryByText('Waiting')).toBeNull()
    // One with nothing to say still says Waiting.
    expect(within(within(running).getByRole('listitem', { name: 'Waiting: Add the index' })).getByText('Waiting')).toBeInTheDocument()
  })

  it('items of a run do not drag', async () => {
    showPage()
    const running = await screen.findByRole('region', { name: 'Running' })
    for (const li of within(within(running).getByRole('list', { name: 'Items in Audit log' })).getAllByRole('listitem')) {
      expect(li).not.toHaveAttribute('draggable', 'true')
    }
    expect(rowOf('Fix the flaky sweep test')).toHaveAttribute('draggable', 'true')
  })

  it('Start now starts Night shift, a refused start says why, and Stop stops a run', async () => {
    const { bridge } = showPage()
    const spy = spyShifts(bridge)
    spy.start.mockRejectedValueOnce(new Error('Night shift is already running'))
    fireEvent.click(await within(await waitFor(() => groupCard('Night shift'))).findByRole('button', { name: 'Start now' }))
    expect(await within(groupCard('Night shift')).findByRole('alert')).toHaveTextContent('Night shift is already running')
    expect(spy.start).toHaveBeenLastCalledWith('night')

    fireEvent.click(within(groupCard('Night shift')).getByRole('button', { name: 'Start now' }))
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Running' })).getByRole('listitem', { name: 'Night shift' })).toBeInTheDocument())
    expect(within(groupCard('Night shift')).getByText('Drop work here to run it tonight')).toBeInTheDocument()

    const audit = within(screen.getByRole('region', { name: 'Running' })).getByRole('listitem', { name: 'Audit log' })
    fireEvent.click(within(audit).getByRole('button', { name: 'Stop' }))
    expect(spy.stop).toHaveBeenCalledExactlyOnceWith('run-audit')
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Past' })).getByRole('button', { name: /Audit log · 1 of 3 done · Stopped/ })).toBeInTheDocument())
  })

  it('Start on a group of the user’s turns it into a run, and the group goes', async () => {
    const { bridge } = showPage()
    const spy = spyShifts(bridge)
    fireEvent.click(await within(await waitFor(() => groupCard('Docs pass'))).findByRole('button', { name: 'Start' }))
    expect(spy.start).toHaveBeenCalledExactlyOnceWith('group-docs')
    const run = await within(screen.getByRole('region', { name: 'Running' })).findByRole('listitem', { name: 'Docs pass' })
    expect(rowNames(run, 'Items in Docs pass')).toEqual(['Waiting: Rewrite the README’s setup section', 'Waiting: Document the export API’s new status column'])
    expect(within(groupCards()).queryByRole('listitem', { name: 'Docs pass' })).toBeNull()
  })

  it('Dissolve sends a group’s items back to Queued, and the group goes', async () => {
    const { bridge } = showPage()
    const spy = spyShifts(bridge)
    fireEvent.click(await screen.findByRole('button', { name: 'More actions for Docs pass' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Dissolve' }))
    await waitFor(() => expect(within(groupCards()).queryByRole('listitem', { name: 'Docs pass' })).toBeNull())
    expect(spy.move.mock.calls).toEqual([
      ['item-readme', null],
      ['item-api-docs', null],
    ])
    expect(within(queued()).getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual([
      'Rewrite the README’s setup section',
      'Document the export API’s new status column',
      'Investigate why search slows down on big ledgers',
    ])
  })

  it('an item opens in place: Enter saves what to do, Remove takes it out', async () => {
    const { bridge } = showPage()
    const spy = spyShifts(bridge)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Fix the flaky sweep test' }))
    const task = within(rowOf('Fix the flaky sweep test')).getByRole('textbox', { name: 'What to do' })
    expect(rowOf('Fix the flaky sweep test')).not.toHaveAttribute('draggable', 'true')
    fireEvent.change(task, { target: { value: 'Fix the flaky sweep test for good' } })
    fireEvent.keyDown(task, { key: 'Enter' })
    await waitFor(() => expect(spy.update).toHaveBeenCalledExactlyOnceWith('item-flaky', { task: 'Fix the flaky sweep test for good' }))
    expect(await screen.findByRole('button', { name: 'Edit Fix the flaky sweep test for good' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Edit Tidy the settings page copy' }))
    const check = within(rowOf('Tidy the settings page copy')).getByRole('textbox', { name: 'Check' })
    fireEvent.change(check, { target: { value: 'pnpm lint' } })
    fireEvent.keyDown(check, { key: 'Enter' })
    await waitFor(() => expect(spy.update).toHaveBeenLastCalledWith('item-settings', { check: 'pnpm lint' }))
    // Its own model goes back to the shift model.
    fireEvent.click(within(rowOf('Tidy the settings page copy')).getByRole('button', { name: 'Use the shift model' }))
    await waitFor(() => expect(spy.update).toHaveBeenLastCalledWith('item-settings', { model: null, effort: null }))
    fireEvent.click(within(rowOf('Tidy the settings page copy')).getByRole('button', { name: 'Remove' }))
    expect(spy.remove).toHaveBeenCalledExactlyOnceWith('item-settings')
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'Tidy the settings page copy' })).toBeNull())
  })

  it('blank words are not saved, and a refused save says why and keeps the item open', async () => {
    const { bridge } = showPage()
    const spy = spyShifts(bridge)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Fix the flaky sweep test' }))
    let task = within(rowOf('Fix the flaky sweep test')).getByRole('textbox', { name: 'What to do' })
    fireEvent.change(task, { target: { value: '   ' } })
    fireEvent.keyDown(task, { key: 'Enter' })
    expect(await screen.findByRole('button', { name: 'Edit Fix the flaky sweep test' })).toBeInTheDocument()
    expect(spy.update).not.toHaveBeenCalled()

    spy.update.mockRejectedValueOnce(new Error('That item is gone'))
    fireEvent.click(screen.getByRole('button', { name: 'Edit Fix the flaky sweep test' }))
    task = within(rowOf('Fix the flaky sweep test')).getByRole('textbox', { name: 'What to do' })
    fireEvent.change(task, { target: { value: 'Fix it' } })
    fireEvent.keyDown(task, { key: 'Enter' })
    expect(await within(rowOf('Fix the flaky sweep test')).findByRole('alert')).toHaveTextContent('That item is gone')
    expect(within(rowOf('Fix the flaky sweep test')).getByRole('textbox', { name: 'What to do' })).toHaveValue('Fix it')
  })

  it('the add box adds to Night shift on the shift model by default, or to the group or Queued picked', async () => {
    // With the preview's sessions, so the box has recent folders, and the folder last picked on Home.
    const settings = { ...SETTLED, [FOLDER_KEY]: LEDGER, [SHIFT_SETTINGS_KEY]: JSON.stringify({ model: 'gpt-6.2-sol', effort: 'medium' }) }
    const seed = withShiftsPreview({ settings }, null)
    const { bridge } = showPage(seed)
    const spy = spyShifts(bridge)
    const box = await screen.findByRole('combobox', { name: 'Message' })
    // The shift model, no permission picker, and where the work goes.
    expect(await screen.findByRole('button', { name: /GPT-6.2 Sol/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Permissions/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Add to: Night shift' })).toBeInTheDocument()
    await screen.findByRole('button', { name: /^Folder: / })
    fireEvent.change(box, { target: { value: 'Upgrade the date library' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() =>
      expect(spy.add).toHaveBeenCalledExactlyOnceWith({
        task: 'Upgrade the date library',
        folder: LEDGER,
        model: null,
        effort: null,
        check: '',
        sourceRunId: null,
        groupId: 'night',
      }),
    )
    await waitFor(() => expect(rowNames(groupCard('Night shift'), 'Waiting in Night shift')).toContain('Upgrade the date library'))
    await waitFor(() => expect(box).toHaveValue(''))

    fireEvent.click(screen.getByRole('button', { name: 'Add to: Night shift' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Docs pass' }))
    fireEvent.change(box, { target: { value: 'Proofread the docs' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(spy.add).toHaveBeenLastCalledWith(expect.objectContaining({ task: 'Proofread the docs', groupId: 'group-docs' })))

    fireEvent.click(screen.getByRole('button', { name: 'Add to: Docs pass' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Queued' }))
    fireEvent.change(box, { target: { value: 'Look into the slow sync' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(spy.add).toHaveBeenLastCalledWith(expect.objectContaining({ task: 'Look into the slow sync', groupId: null })))
    await waitFor(() => expect(within(queued()).getByRole('listitem', { name: 'Look into the slow sync' })).toBeInTheDocument())
  })

  it('a model picked in the add box is the item’s own, even the shift model; a folder picked there leaves Home’s as it was', async () => {
    const settings = { ...SETTLED, [FOLDER_KEY]: LEDGER, [SHIFT_SETTINGS_KEY]: JSON.stringify({ model: 'gpt-6.2-sol', effort: 'medium' }) }
    const { bridge } = showPage(withShiftsPreview({ settings }, null))
    const spy = spyShifts(bridge)
    const box = await screen.findByRole('combobox', { name: 'Message' })
    // Picked, though it is the shift model: the item keeps it when Settings > Shifts changes.
    fireEvent.click(await screen.findByRole('button', { name: 'Model: GPT-6.2 Sol' }))
    fireEvent.click(await screen.findByRole('option', { name: 'GPT-6.2 Sol' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Folder: ledger' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Choose folder…' }))
    expect(await screen.findByRole('button', { name: 'Folder: new-project' })).toBeInTheDocument()
    fireEvent.change(box, { target: { value: 'Upgrade the date library' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(spy.add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ folder: '/Users/you/work/new-project', model: 'gpt-6.2-sol', effort: 'medium' })))
    expect(await bridge.settings.get(FOLDER_KEY)).toBe(LEDGER)
  })

  it('no shift picker offers Fast, since an item keeps only its model and effort', async () => {
    showPage(withShiftsPreview({ settings: SETTLED }, null))
    await screen.findByRole('combobox', { name: 'Message' })
    // Opus 5.5 and GPT-6.2 Sol both offer fast mode in a session's picker.
    fireEvent.click(await screen.findByRole('button', { name: 'Model: Opus 5.5' }))
    const opus = await screen.findByRole('option', { name: 'Opus 5.5' })
    expect(screen.queryByRole('option', { name: /^Fast/ })).toBeNull()
    fireEvent.click(opus)

    fireEvent.click(screen.getByRole('button', { name: 'Edit Tidy the settings page copy' }))
    fireEvent.click(within(rowOf('Tidy the settings page copy')).getByRole('button', { name: 'Model: GPT-6.2 Sol' }))
    expect(await screen.findByRole('option', { name: 'GPT-6.2 Sol' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /^Fast/ })).toBeNull()
  })

  it('the add box starts in the newest recent folder when Home has none of them, and on what a new session starts on with no shift model', async () => {
    const { bridge } = showPage(withShiftsPreview({ settings: SETTLED }, null))
    const recent = await bridge.sessions.folders()
    await screen.findByRole('combobox', { name: 'Message' })
    expect(await screen.findByRole('button', { name: `Folder: ${recent[0]!.split('/').pop()}` })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Model: Opus 5.5' })).toBeInTheDocument()
  })

  it('a model no longer offered never shows as picked: an item’s own says it is gone, and the add box starts on the default', async () => {
    // Discovery lists Astra alone: Sol is retired.
    setDiscovered({ codex: [{ id: 'gpt-6.2-astra', provider: 'codex', label: 'GPT-6.2 Astra', current: true }] })
    showPage(seedWith(preview(), { [SHIFT_SETTINGS_KEY]: JSON.stringify({ model: 'gpt-6.2-sol', effort: 'medium' }) }))
    await screen.findByRole('combobox', { name: 'Message' })
    // An item's own model says it is gone: the item would fail to start on it.
    expect(within(rowOf('Tidy the settings page copy')).getByText('GPT-6.2 Sol is no longer offered')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Model: Opus 5.5' })).toBeInTheDocument()
    // Opened, the item offers the way back to the shift model all the same.
    fireEvent.click(screen.getByRole('button', { name: 'Edit Tidy the settings page copy' }))
    expect(within(rowOf('Tidy the settings page copy')).getByRole('button', { name: 'Use the shift model' })).toBeInTheDocument()
  })

  it('a past run opens its brief, what needs the user first, each with its state, check, changes, summary and session', async () => {
    const { onOpenSession, onSelectRun } = showPage(seedWith({ groups: [], items: [], runs: [fiveRun] }))
    fireEvent.click(await screen.findByRole('button', { name: 'Dec 10 · Night shift · 4 of 5 done · 1 needs you' }))
    expect(onSelectRun).toHaveBeenLastCalledWith('run-five')
    const brief = await screen.findByRole('article', { name: 'Night shift · Dec 10 · 4 of 5 done · 1 needs you' })
    expect(within(brief).getByRole('heading', { level: 1 })).toHaveTextContent('Night shift · Dec 10 · 4 of 5 done · 1 needs you')
    const items = within(within(brief).getByRole('list', { name: 'Items' })).getAllByRole('listitem')
    expect(items.map((li) => li.getAttribute('aria-label'))).toEqual([
      'Needs you: Keep archived rows',
      'Done: Stream the export',
      'Done: Tidy the copy',
      'Done: Rename the columns',
      'Done: Add the index',
    ])
    expect(within(items[0]!).getByText('Asks how archived rows count toward the totals')).toBeInTheDocument()
    const stream = items[1]!
    expect(within(stream).getByText('Check passed')).toBeInTheDocument()
    expect(within(stream).getByText('pnpm test')).toBeInTheDocument()
    expect(within(stream).getByText('ledger · 3 files, +40 −12')).toBeInTheDocument()
    expect(within(stream).getByText(/Rows stream now/)).toBeInTheDocument()
    expect(within(items[2]!).getByText('ledger · No changes')).toBeInTheDocument()
    expect(within(items[2]!).queryByText(/^Check/)).toBeNull()
    expect(within(items[2]!).queryByRole('button', { name: 'Open session' })).toBeNull()
    fireEvent.click(within(stream).getByRole('button', { name: 'Open session' }))
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'run-five' }), expect.objectContaining({ id: 'a' }))

    // Back to the queue.
    fireEvent.click(within(brief).getByRole('button', { name: 'Shifts' }))
    expect(onSelectRun).toHaveBeenLastCalledWith(undefined)
    expect(await screen.findByRole('heading', { level: 1, name: 'Shifts' })).toBeInTheDocument()
  })

  it('a failed check reads once, as the item’s state, with what ran and why', async () => {
    const failed = runItem('f', 'Speed up the query', {
      phase: 'check_failed',
      check: { command: 'pnpm test', result: 'failed', detail: '2 tests failed' },
    })
    showPage(seedWith({ groups: [], items: [], runs: [{ ...fiveRun, items: [failed] }] }), 'run-five')
    const item = await screen.findByRole('listitem', { name: 'Check failed: Speed up the query' })
    expect(within(item).getAllByText('Check failed')).toHaveLength(1)
    expect(within(item).getByText('pnpm test')).toBeInTheDocument()
    expect(within(item).getByText('2 tests failed')).toBeInTheDocument()
  })

  it('a run the page does not list is read by its id', async () => {
    // The page's state holds the recent runs only; an older brief, restored, is still there by its id.
    const { bridge } = showPage(seedWith({ groups: [], items: [], runs: [fiveRun] }), 'run-five', (b) => {
      const listed = b.shifts.state
      vi.spyOn(b.shifts, 'state').mockImplementation(async () => ({ ...(await listed()), past: [] }))
    })
    const brief = await screen.findByRole('article', { name: 'Night shift · Dec 10 · 4 of 5 done · 1 needs you' })
    expect(findRun(await bridge.shifts.state(), 'run-five')).toBeUndefined()
    const items = within(within(brief).getByRole('list', { name: 'Items' })).getAllByRole('listitem')
    expect(items.map((li) => li.getAttribute('aria-label'))).toEqual([
      'Needs you: Keep archived rows',
      'Done: Stream the export',
      'Done: Tidy the copy',
      'Done: Rename the columns',
      'Done: Add the index',
    ])
    expect(within(items[0]!).getByText('Asks how archived rows count toward the totals')).toBeInTheDocument()
  })

  it('a gone run says so, with the way back', async () => {
    const { onSelectRun } = showPage(seedWith({ groups: [], items: [], runs: [] }), 'run-gone')
    expect(await screen.findByText('This run is gone')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Back to Shifts' }))
    expect(onSelectRun).toHaveBeenLastCalledWith(undefined)
  })
})

describe('the Shifts tab in Orbit', () => {
  /** The sample board with the shifts preview. */
  const shiftSeed = (settings: Record<string, string> = {}): FixtureSeed => {
    const seed = withShiftsPreview(sampleSeed(), null)
    return { ...seed, settings: { ...seed.settings, ...SETTLED, ...settings } }
  }

  it('a picked brief is the view, restored after a restart; its Open session opens the thread, whose breadcrumb leads back to it by name', async () => {
    const bridge = createFixtureBridge(shiftSeed({ 'ui.selected': 'shifts' }))
    const first = render(<App bridge={bridge} />)
    const past = await screen.findByRole('region', { name: 'Past' })
    fireEvent.click(within(past).getAllByRole('button')[0]!)
    const brief = await screen.findByRole('article', { name: /^Night shift · .* · 2 of 4 done · 2 need you$/ })
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('shifts:run-night-1'))
    first.unmount()
    render(<App bridge={bridge} />)
    const restored = await screen.findByRole('article', { name: brief.getAttribute('aria-label')! })
    const stream = within(restored).getByRole('listitem', { name: 'Done: Stream the CSV export instead of building it in memory' })
    fireEvent.click(within(stream).getByRole('button', { name: 'Open session' }))
    const crumbs = await screen.findByRole('navigation', { name: 'Breadcrumb' })
    await waitFor(() => expect(within(crumbs).getByText('Stream the CSV export')).toHaveAttribute('aria-current', 'page'))
    fireEvent.click(within(crumbs).getByRole('button', { name: 'Night shift' }))
    expect(await screen.findByRole('article', { name: brief.getAttribute('aria-label')! })).toBeInTheDocument()
  })

  it('a shift’s session takes extra folders like any session: its thread’s `+` menu adds them', async () => {
    const bridge = createFixtureBridge(shiftSeed({ 'ui.selected': 'shifts:run-night-1' }))
    render(<App bridge={bridge} />)
    const brief = await screen.findByRole('article', { name: /^Night shift · / })
    const stream = within(brief).getByRole('listitem', { name: 'Done: Stream the CSV export instead of building it in memory' })
    fireEvent.click(within(stream).getByRole('button', { name: 'Open session' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Add' }))
    expect(within(screen.getByRole('menu', { name: 'Add' })).getByRole('menuitem', { name: 'Add folder' })).toBeInTheDocument()
  })

  it('a Home card of a shift’s session, and of the thread its work came from, links to the run', async () => {
    const bridge = createFixtureBridge(shiftSeed({ 'ui.selected': 'board' }))
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Viewed [0-9]+$/ }))
    expect(await screen.findByRole('button', { name: 'Added to Night shift: Needs you' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Night shift: Needs you' }))
    const brief = await screen.findByRole('article', { name: /^Night shift · .* · 2 of 4 done · 2 need you$/ })
    expect(within(brief).getByRole('listitem', { name: 'Needs you: Keep archived rows in the CSV export, marked by a status column' })).toBeInTheDocument()
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('shifts:run-night-1'))
  })

  it('Running now lists a shift’s items at work, with the run’s name and the item’s state, and View shift opens the run', async () => {
    const bridge = createFixtureBridge(shiftSeed({ 'ui.selected': 'agents' }))
    render(<App bridge={bridge} />)
    const row = await screen.findByRole('listitem', { name: 'Audit log in Add cursor pagination to the audit log API' })
    expect(within(row).getByText('Working')).toBeInTheDocument()
    fireEvent.click(within(row).getByRole('button', { name: 'View shift' }))
    expect(await screen.findByRole('article', { name: /^Audit log · .* · 1 of 3 done$/ })).toBeInTheDocument()
  })
})
