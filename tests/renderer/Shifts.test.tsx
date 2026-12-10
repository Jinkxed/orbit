import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed, withShiftsPreview } from '../../src/renderer/fixtures/orbit.fixture'
import type { FixtureSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { OpenLink } from '../../src/renderer/openExternal'
import { ShiftDetail } from '../../src/renderer/shifts/ShiftDetail'
import { Shifts } from '../../src/renderer/shifts/Shifts'
import { CHECK_WORDS, type ShiftCheckResult, type ShiftItemPhase, type ShiftItemView, type ShiftView } from '../../src/shared/shifts'

const SETTLED = { 'agent.preferred': 'claude' }
/** The sample board with the shifts preview: last night's Export fixes (past), an active and an upcoming shift. */
const shiftSeed = (settings: Record<string, string> = {}): FixtureSeed => {
  const seed = withShiftsPreview(sampleSeed(), null)
  return { ...seed, settings: { ...seed.settings, ...SETTLED, ...settings } }
}
/** The preview's shifts, by id, to render a page or a brief on its own. */
const previewShift = (id: string): ShiftView => withShiftsPreview({}, null).shifts!.find((s) => s.id === id)!

const rail = () => screen.getByRole('navigation', { name: 'Shifts' })
const items = (scope: HTMLElement) => within(within(scope).getByRole('list', { name: 'Items' })).getAllByRole('listitem', { name: /:/ })
const itemNames = (scope: HTMLElement) => items(scope).map((li) => li.getAttribute('aria-label'))

/** A brief rendered alone, on a fixture bridge, with the open callbacks spied. */
function showDetail(shift: ShiftView, seed: FixtureSeed = shiftSeed()) {
  const bridge = createFixtureBridge(seed)
  const onOpenSession = vi.fn()
  const onOpenSource = vi.fn()
  const onBack = vi.fn()
  const openLink = vi.fn()
  render(
    <OpenLink.Provider value={openLink}>
      <ShiftDetail bridge={bridge} shift={shift} now={Date.now()} onBack={onBack} onOpenSession={onOpenSession} onOpenSource={onOpenSource} />
    </OpenLink.Provider>,
  )
  return { bridge, onOpenSession, onOpenSource, onBack, openLink, article: screen.getByRole('article', { name: shift.title }) }
}

describe('the Shifts tab', () => {
  it('lists Active, Upcoming and Past in that order beside the picked shift, which a restart restores', async () => {
    const bridge = createFixtureBridge(shiftSeed({ 'ui.selected': 'shifts:shift-night-1' }))
    const first = render(<App bridge={bridge} />)
    const nav = await waitFor(rail)
    await waitFor(() => expect(within(nav).getAllByRole('tablist').map((r) => r.getAttribute('aria-label'))).toEqual(['Active', 'Upcoming', 'Past']))
    expect(within(within(nav).getByRole('tablist', { name: 'Active' })).getByRole('tab', { name: /Audit log pagination/ })).toHaveAttribute('aria-selected', 'false')
    expect(within(within(nav).getByRole('tablist', { name: 'Upcoming' })).getByRole('tab', { name: /Date library upgrade/ })).toHaveAttribute('aria-selected', 'false')
    const past = within(within(nav).getByRole('tablist', { name: 'Past' })).getByRole('tab', { name: /Export fixes/ })
    // The picked shift is the chosen tab, and says how many items wait on Chad.
    expect(past).toHaveAttribute('aria-selected', 'true')
    expect(past).toHaveTextContent('3 need you')
    expect(screen.getByRole('tab', { name: 'Shifts' })).toHaveAttribute('aria-selected', 'true')

    // Its brief: where it ran and its counts, the thread it came from, no Stop shift now it is past.
    const article = await screen.findByRole('article', { name: 'Export fixes' })
    expect(within(article).getByText('This Mac · ledger · 3 items · 3 need you · 1 ready')).toBeInTheDocument()
    expect(within(article).getByText(/^Started .* · Finished /)).toBeInTheDocument()
    expect(within(article).getByRole('button', { name: 'Open source thread' })).toBeInTheDocument()
    expect(within(article).queryByRole('button', { name: 'Stop shift' })).toBeNull()

    // Another pick is saved as the view, and comes back after a restart.
    fireEvent.click(within(nav).getByRole('tab', { name: /Audit log pagination/ }))
    await screen.findByRole('article', { name: 'Audit log pagination' })
    await waitFor(async () => expect(await bridge.settings.get('ui.selected')).toBe('shifts:shift-away-1'))
    first.unmount()
    render(<App bridge={bridge} />)
    expect(await screen.findByRole('article', { name: 'Audit log pagination' })).toBeInTheDocument()
  })

  it('shows the brief items decisions first, then ready work, then failed or stopped work, then work still going', () => {
    const night = previewShift('shift-night-1')
    const [archived, stream, query] = night.items as [ShiftItemView, ShiftItemView, ShiftItemView]
    const queued: ShiftItemView = { ...stream, id: 'item-later', outcome: 'Tidy the export docs', phase: 'queued', verification: null, summary: null, runId: null, sessionKey: null }
    // Stored in the opposite order: the brief still leads with what waits on Chad.
    const { article } = showDetail({ ...night, items: [queued, query, stream, archived] })
    expect(itemNames(article)).toEqual([
      `1 decision: ${archived.outcome}`,
      `Ready for review: ${stream.outcome}`,
      `Check failed: ${query.outcome}`,
      'Queued: Tidy the export docs',
    ])
  })

  it('the brief the worker received sits behind a disclosure', () => {
    const { article } = showDetail(previewShift('shift-night-1'))
    expect(within(article).queryByText('Decisions held for you')).toBeNull()
    fireEvent.click(within(article).getByRole('button', { name: /The brief/ }))
    expect(within(article).getByText('Decisions held for you')).toBeInTheDocument()
    expect(within(article).getByText('How archived rows count toward totals')).toBeInTheDocument()
    expect(within(article).getByText('tests/export/totals.test.ts')).toBeInTheDocument()
  })

  it("an active shift offers Stop shift, which ends it: it moves to Past and what had not settled reads Stopped", async () => {
    render(<App bridge={createFixtureBridge(shiftSeed({ 'ui.selected': 'shifts:shift-away-1' }))} />)
    const article = await screen.findByRole('article', { name: 'Audit log pagination' })
    expect(within(article).getByText(/^Started .* · Stop starting work at /)).toBeInTheDocument()
    // One item: its counts say what it is doing, not that there is one.
    expect(within(article).getByText('This Mac · ledger · 1 working')).toBeInTheDocument()
    expect(itemNames(article)).toEqual(['Working: Add cursor pagination to the audit log API'])
    fireEvent.click(within(article).getByRole('button', { name: 'Stop shift' }))
    await waitFor(() => expect(within(within(rail()).getByRole('tablist', { name: 'Past' })).getByRole('tab', { name: /Audit log pagination/ })).toBeInTheDocument())
    const stopped = screen.getByRole('article', { name: 'Audit log pagination' })
    expect(within(stopped).queryByRole('button', { name: 'Stop shift' })).toBeNull()
    expect(itemNames(stopped)).toEqual(['Stopped: Add cursor pagination to the audit log API'])
  })

  it('an upcoming shift says when it starts and offers Stop shift', () => {
    const { article } = showDetail(previewShift('shift-night-2'))
    expect(within(article).getByText(/^Starts .* · Stop starting work at /)).toBeInTheDocument()
    expect(within(article).getByRole('button', { name: 'Stop shift' })).toBeInTheDocument()
    // Queued with no session yet: nothing to open or take.
    const [queued] = items(article)
    expect(within(queued!).queryByRole('button')).toBeNull()
  })

  it('Open source thread and Open session reach the sessions in Orbit', async () => {
    render(<App bridge={createFixtureBridge(shiftSeed({ 'ui.selected': 'shifts:shift-night-1' }))} />)
    const article = await screen.findByRole('article', { name: 'Export fixes' })
    const failed = items(article)[2]!
    fireEvent.click(within(failed).getByRole('button', { name: 'Open session' }))
    expect(await screen.findByRole('heading', { name: 'Speed up the export query' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'Shifts' }))
    fireEvent.click(within(await waitFor(rail)).getByRole('tab', { name: /Export fixes/ }))
    fireEvent.click(within(await screen.findByRole('article', { name: 'Export fixes' })).getByRole('button', { name: 'Open source thread' }))
    expect(await screen.findByRole('heading', { name: 'Fix the CSV export dropping archived rows' })).toBeInTheDocument()
  })

  it('at narrow widths Back returns to the list; the frame says when a shift is picked', () => {
    const bridge = createFixtureBridge(shiftSeed())
    const onSelect = vi.fn()
    const shifts = withShiftsPreview({}, null).shifts!
    const page = (selectedId: string | undefined) => (
      <Shifts bridge={bridge} shifts={shifts} selectedId={selectedId} canStart now={Date.now()} onSelect={onSelect} onOpenSession={vi.fn()} onOpenSource={vi.fn()} />
    )
    const view = render(page('shift-night-1'))
    const frame = () => rail().parentElement!
    expect(frame()).toHaveAttribute('data-picked', 'true')
    fireEvent.click(within(screen.getByRole('article', { name: 'Export fixes' })).getByRole('button', { name: 'Shifts' }))
    expect(onSelect).toHaveBeenLastCalledWith(undefined)
    // With none picked, the list shows on its own at narrow widths (the first shift's brief beside it when wide).
    view.rerender(page(undefined))
    expect(frame()).not.toHaveAttribute('data-picked')
    expect(screen.getByRole('article', { name: 'Audit log pagination' })).toBeInTheDocument()
    // That first shift is the chosen tab, yet a click on it still picks it: at narrow widths its brief is not showing.
    const first = within(rail()).getByRole('tab', { name: /Audit log pagination/ })
    expect(first).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(first)
    expect(onSelect).toHaveBeenLastCalledWith('shift-away-1')
  })

  it('with no shifts, says so and offers New shift, which opens the sheet with no thread behind it', async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: { ...SETTLED, 'ui.selected': 'shifts' } })} />)
    expect(await within(await waitFor(rail)).findByText('No shifts yet')).toBeInTheDocument()
    expect(screen.getByText('Hand off work to Codex to finish and check while you are away.')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: 'New shift' })[0]!)
    const sheet = await screen.findByRole('dialog', { name: 'New shift' })
    expect(within(sheet).getByLabelText('Title')).toHaveValue('')
    expect(within(sheet).getByText('Add a title')).toBeInTheDocument()
    expect(within(sheet).getByRole('button', { name: 'Start shift' })).toBeDisabled()
  })

  it('hides the tab and New shift when Codex is not installed and no shift is on record', async () => {
    render(<App bridge={createFixtureBridge({ ...sampleSeed(), agents: { claude: 'installed', codex: 'missing', gemini: 'missing' }, settings: SETTLED })} />)
    await screen.findByRole('region', { name: 'Needs you' })
    await waitFor(() => expect(within(screen.getByRole('tablist', { name: 'Navigation' })).getAllByRole('tab').map((t) => t.textContent?.replace(/\d+$/, ''))).toEqual(['Home', 'Tasks', 'Agents', 'Sites']))
  })
})

describe('a shift item', () => {
  it('answers a decision after the window with Answer, saying the worker will not resume', async () => {
    const { article, bridge } = showDetail(previewShift('shift-night-1'))
    const answer = vi.spyOn(bridge.shifts, 'answer')
    const decision = items(article)[0]!
    expect(within(decision).queryByRole('button', { name: 'Answer and resume' })).toBeNull()
    expect(within(decision).getByText('The shift has stopped starting work, so the worker will not resume')).toBeInTheDocument()
    expect(within(decision).getByText('Recommended: An empty total, so the export sums still match the ledger')).toBeInTheDocument()
    const submit = within(decision).getByRole('button', { name: 'Answer' })
    expect(submit).toBeDisabled()
    fireEvent.change(within(decision).getByRole('textbox', { name: /^Answer: Archived rows have no invoice total/ }), { target: { value: '  An empty total  ' } })
    fireEvent.click(submit)
    await waitFor(() => expect(answer).toHaveBeenCalledWith('decision-totals', 'An empty total'))
  })

  it('answers a decision while the window is open with Answer and resume, and no note', () => {
    const night = previewShift('shift-night-1')
    const { article } = showDetail({ ...night, state: 'active', finishedAt: null, stopStartingAt: new Date(Date.now() + 3_600_000).toISOString() })
    const decision = items(article)[0]!
    expect(within(decision).getByRole('button', { name: 'Answer and resume' })).toBeInTheDocument()
    expect(within(decision).queryByRole('button', { name: 'Answer' })).toBeNull()
    expect(within(decision).queryByText(/will not resume/)).toBeNull()
  })

  it('a failed check reads as failed, with its exit code and tree, and never as success', () => {
    const { article } = showDetail(previewShift('shift-night-1'))
    const failed = items(article)[2]!
    expect(failed).toHaveAccessibleName(/^Check failed: /)
    // Said once, by the item: the evidence gives the command, its exit code and tree, and why.
    expect(within(failed).getAllByText('Check failed')).toHaveLength(1)
    const evidence = within(failed).getByLabelText('Evidence')
    expect(within(evidence).queryByText('Check failed')).toBeNull()
    expect(within(evidence).getByText('pnpm vitest run tests/export')).toBeInTheDocument()
    expect(within(evidence).getByText('Exit code 1 · Tree 9c4e2a7b')).toBeInTheDocument()
    expect(within(evidence).getByText('2 tests failed in tests/export/totals.test.ts: the monthly totals now count archived rows')).toBeInTheDocument()
    expect(failed.textContent).not.toMatch(/passed|Ready|Snapshot|Accepted/)
    // Take over is its next step; Accept stays a quiet choice.
    expect(within(failed).getAllByRole('button').map((b) => b.textContent)).toEqual(['Take over', 'Request rework', 'Accept', 'Open session'])
  })

  it.each(['failed', 'unavailable', 'modified', 'pinned_changed'] as const)('a %s check never shows success words', (result: ShiftCheckResult) => {
    const night = previewShift('shift-night-1')
    const stream = night.items[1]!
    const { article } = showDetail({ ...night, items: [{ ...stream, phase: 'partial', verification: { ...stream.verification!, result, snapshotCommit: null } }] })
    const [item] = items(article)
    expect(within(item!).getByText(CHECK_WORDS[result])).toBeInTheDocument()
    expect(item!.textContent).not.toContain(CHECK_WORDS.passed)
    expect(item!.textContent).not.toMatch(/Ready for review|Snapshot/)
  })

  it('a handed-back item with no check run says the check did not run', () => {
    const night = previewShift('shift-night-1')
    const { article } = showDetail({ ...night, items: [{ ...night.items[1]!, phase: 'interrupted', verification: null }] })
    expect(within(items(article)[0]!).getByText(CHECK_WORDS.unavailable)).toBeInTheDocument()
  })

  it('says why an item stopped once: from its check when the check says it, else from the item', () => {
    const night = previewShift('shift-night-1')
    const stream = night.items[1]!
    const none = { ...stream.verification!, result: 'unavailable' as const, command: '', exitCode: null, snapshotCommit: null, logPath: null, detail: 'No check was confirmed' }
    const { article } = showDetail({
      ...night,
      items: [
        { ...stream, id: 'a', phase: 'partial', phaseDetail: 'No check was confirmed', verification: none },
        { ...stream, id: 'b', phase: 'partial', phaseDetail: 'The check passed, but the worker changed nothing', verification: { ...none, result: 'passed', detail: '43 tests passed' } },
      ],
    })
    const [unchecked, unchanged] = items(article) as [HTMLElement, HTMLElement]
    expect(within(unchecked).getAllByText('No check was confirmed')).toHaveLength(1)
    expect(within(unchecked).getByText(CHECK_WORDS.unavailable)).toBeInTheDocument()
    expect(within(unchanged).getByText('The check passed, but the worker changed nothing')).toBeInTheDocument()
    expect(within(unchanged).getByText('43 tests passed')).toBeInTheDocument()
  })

  it('a decision answered after the window hands the item back: partial, saying why, with Take over first', async () => {
    render(<App bridge={createFixtureBridge(shiftSeed({ 'ui.selected': 'shifts:shift-night-1' }))} />)
    const article = await screen.findByRole('article', { name: 'Export fixes' })
    const decision = items(article)[0]!
    fireEvent.change(within(decision).getByRole('textbox', { name: /^Answer: Archived rows have no invoice total/ }), { target: { value: 'An empty total' } })
    fireEvent.click(within(decision).getByRole('button', { name: 'Answer' }))
    const handedBack = await waitFor(() => within(article).getByRole('listitem', { name: /^Partial, not verified: Keep archived rows/ }))
    expect(within(handedBack).getByText('Answered after the shift stopped starting work: take over to continue')).toBeInTheDocument()
    expect(within(handedBack).queryByRole('textbox')).toBeNull()
    expect(within(handedBack).getAllByRole('button').map((b) => b.textContent)).toEqual(['Take over', 'Request rework', 'Accept', 'Open session'])
  })

  it('a decision asked in a turn still running says why it waits, keeps what was written, and takes the answer once the worker waits on it', () => {
    const night = previewShift('shift-night-1')
    const open = { ...night, state: 'active' as const, finishedAt: null, stopStartingAt: new Date(Date.now() + 3_600_000).toISOString() }
    const bridge = createFixtureBridge(shiftSeed())
    const page = (phase: ShiftItemPhase) => (
      <ShiftDetail bridge={bridge} shift={{ ...open, items: [{ ...night.items[0]!, phase }] }} now={Date.now()} onBack={vi.fn()} onOpenSession={vi.fn()} onOpenSource={vi.fn()} />
    )
    const view = render(page('running'))
    const decision = () => items(screen.getByRole('article', { name: night.title }))[0]!
    const finishing = 'The worker is still finishing its turn: answer once it is waiting on you'
    expect(within(decision()).getByText(finishing)).toBeInTheDocument()
    expect(within(decision()).queryByRole('button', { name: /^Answer/ })).toBeNull()
    const box = within(decision()).getByRole('textbox', { name: /^Answer: Archived rows have no invoice total/ })
    fireEvent.change(box, { target: { value: 'An empty total' } })
    view.rerender(page('needs_decision'))
    expect(within(decision()).queryByText(finishing)).toBeNull()
    expect(within(decision()).getByRole('textbox', { name: /^Answer: / })).toHaveValue('An empty total')
    expect(within(decision()).getByRole('button', { name: 'Answer and resume' })).toBeEnabled()
  })

  it('an open decision of a stopped item says Orbit does not resume it, with no answer field', () => {
    const night = previewShift('shift-night-1')
    const { article } = showDetail({ ...night, items: [{ ...night.items[0]!, phase: 'stopped' }] })
    const decision = items(article)[0]!
    expect(within(decision).getByText('The shift was stopped, so Orbit does not resume its worker')).toBeInTheDocument()
    expect(within(decision).queryByRole('textbox')).toBeNull()
    expect(within(decision).queryByRole('button', { name: /^Answer/ })).toBeNull()
  })

  it('a stopped or taken-over item with a decision still open reads as what it is, after the work waiting on Chad, with no answer field', () => {
    const night = previewShift('shift-night-1')
    const [archived, stream] = night.items as [ShiftItemView, ShiftItemView]
    const { article } = showDetail({ ...night, items: [{ ...archived, id: 'stopped', phase: 'stopped' }, { ...archived, id: 'taken', phase: 'taken_over' }, stream] })
    expect(itemNames(article)).toEqual([`Ready for review: ${stream.outcome}`, `Stopped: ${archived.outcome}`, `Taken over: ${archived.outcome}`])
    for (const item of items(article).slice(1)) {
      expect(within(item).queryByRole('textbox')).toBeNull()
      expect(within(item).queryByRole('button', { name: /^Answer/ })).toBeNull()
    }
  })

  it('a result sent back for rework offers Take over first, to do the rework', async () => {
    const night = previewShift('shift-night-1')
    const { article, bridge, onOpenSession } = showDetail({ ...night, items: [{ ...night.items[1]!, review: 'rework' }] })
    const takeOver = vi.spyOn(bridge.shifts, 'takeOver')
    const reworked = items(article)[0]!
    expect(reworked).toHaveAccessibleName(/^Rework requested: /)
    expect(within(reworked).getAllByRole('button').map((b) => [b.textContent, b.getAttribute('data-hierarchy')])).toEqual([
      ['Take over', 'primary'],
      ['Open session', 'ghost'],
    ])
    fireEvent.click(within(reworked).getByRole('button', { name: 'Take over' }))
    await waitFor(() => expect(takeOver).toHaveBeenCalledWith('item-stream'))
    await waitFor(() => expect(onOpenSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'item-stream' })))
  })

  it('a passed check shows its evidence and log, and Accept marks the item accepted', async () => {
    const { article, bridge, openLink } = showDetail(previewShift('shift-night-1'))
    const review = vi.spyOn(bridge.shifts, 'review')
    const ready = items(article)[1]!
    const evidence = within(ready).getByLabelText('Evidence')
    expect(within(evidence).getByText('Check passed')).toBeInTheDocument()
    expect(within(evidence).getByText('Exit code 0 · Tree 3f9a1c27 · Snapshot a7d2e91f on shift/stream-export')).toBeInTheDocument()
    expect(within(evidence).getByText('43 tests passed')).toBeInTheDocument()
    fireEvent.click(within(evidence).getByRole('link', { name: 'Check log' }))
    expect(openLink).toHaveBeenCalledWith('/Users/you/Library/Application Support/Orbit/Data/shifts/night/stream-export/check.log', null)
    expect(within(ready).getAllByRole('button').map((b) => b.textContent)).toEqual(['Accept', 'Request rework', 'Take over', 'Open session'])
    fireEvent.click(within(ready).getByRole('button', { name: 'Accept' }))
    await waitFor(() => expect(review).toHaveBeenCalledWith('item-stream', 'accepted'))
  })

  it('Take over stops dispatching the worker and opens its session', async () => {
    const { article, bridge, onOpenSession } = showDetail(previewShift('shift-night-1'))
    const takeOver = vi.spyOn(bridge.shifts, 'takeOver')
    fireEvent.click(within(items(article)[2]!).getByRole('button', { name: 'Take over' }))
    await waitFor(() => expect(takeOver).toHaveBeenCalledWith('item-query'))
    await waitFor(() => expect(onOpenSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'item-query' })))
  })
})

describe('an action main refuses', () => {
  it('Answer says why, in its decision', async () => {
    const { article, bridge } = showDetail(previewShift('shift-night-1'))
    vi.spyOn(bridge.shifts, 'answer').mockRejectedValue(new Error('That decision already has an answer'))
    const decision = items(article)[0]!
    fireEvent.change(within(decision).getByRole('textbox', { name: /^Answer: / }), { target: { value: 'An empty total' } })
    fireEvent.click(within(decision).getByRole('button', { name: 'Answer' }))
    expect(await within(decision).findByRole('alert')).toHaveTextContent(/^That decision already has an answer$/)
  })

  it('Stop shift says why, under the header', async () => {
    const { article, bridge } = showDetail(previewShift('shift-night-2'))
    vi.spyOn(bridge.shifts, 'stop').mockRejectedValue(new Error('Shifts are not available in this launch'))
    fireEvent.click(within(article).getByRole('button', { name: 'Stop shift' }))
    const alert = await within(article).findByRole('alert')
    expect(alert).toHaveTextContent(/^Shifts are not available in this launch$/)
    expect(alert.closest('header')).not.toBeNull()
  })

  it('Take over says why, in its item, and opens nothing', async () => {
    const { article, bridge, onOpenSession } = showDetail(previewShift('shift-night-1'))
    vi.spyOn(bridge.shifts, 'takeOver').mockRejectedValue(new Error('Shifts are not available in this launch'))
    const failed = items(article)[2]!
    fireEvent.click(within(failed).getByRole('button', { name: 'Take over' }))
    expect(await within(failed).findByRole('alert')).toHaveTextContent(/^Shifts are not available in this launch$/)
    expect(onOpenSession).not.toHaveBeenCalled()
  })

  it.each(['Accept', 'Request rework'])('%s says why, in its item', async (name) => {
    const { article, bridge } = showDetail(previewShift('shift-night-1'))
    vi.spyOn(bridge.shifts, 'review').mockRejectedValue(new Error('Only a handed-back item awaiting review is reviewed'))
    const ready = items(article)[1]!
    fireEvent.click(within(ready).getByRole('button', { name }))
    expect(await within(ready).findByRole('alert')).toHaveTextContent(/^Only a handed-back item awaiting review is reviewed$/)
  })
})

describe('a session opened from a shift', () => {
  it("Back returns to the shift's brief, across the card's other tabs", async () => {
    render(<App bridge={createFixtureBridge(shiftSeed({ 'ui.selected': 'shifts:shift-night-1' }))} />)
    const article = await screen.findByRole('article', { name: 'Export fixes' })
    fireEvent.click(within(items(article)[2]!).getByRole('button', { name: 'Open session' }))
    await screen.findByRole('heading', { name: 'Speed up the export query' })
    // The thread it was handed off from is another tab of the worker's card: Back still returns to the shift.
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Sessions on this card' })).getByRole('tab', { name: /Fix the CSV export dropping archived rows/ }))
    await screen.findByRole('heading', { name: 'Fix the CSV export dropping archived rows' })
    fireEvent.click(screen.getByRole('button', { name: 'Shift' }))
    expect(await screen.findByRole('article', { name: 'Export fixes' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Shifts' })).toHaveAttribute('aria-selected', 'true')
  })

  it('Open source thread returns there too', async () => {
    render(<App bridge={createFixtureBridge(shiftSeed({ 'ui.selected': 'shifts:shift-night-1' }))} />)
    fireEvent.click(within(await screen.findByRole('article', { name: 'Export fixes' })).getByRole('button', { name: 'Open source thread' }))
    await screen.findByRole('heading', { name: 'Fix the CSV export dropping archived rows' })
    expect(screen.queryByRole('button', { name: 'Home' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Shift' }))
    expect(await screen.findByRole('article', { name: 'Export fixes' })).toBeInTheDocument()
  })

  it('the same session reached from Home afterwards goes back Home', async () => {
    render(<App bridge={createFixtureBridge(shiftSeed({ 'ui.selected': 'shifts:shift-away-1' }))} />)
    fireEvent.click(within(await screen.findByRole('article', { name: 'Audit log pagination' })).getByRole('button', { name: 'Open session' }))
    await screen.findByRole('heading', { name: 'Add cursor pagination to the audit log API' })
    expect(screen.getByRole('button', { name: 'Shift' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: /^Home/ }))
    const working = await screen.findByRole('region', { name: 'Working' })
    fireEvent.click(within(working).getByRole('button', { name: 'Open Add cursor pagination to the audit log API' }))
    await screen.findByRole('heading', { name: 'Add cursor pagination to the audit log API' })
    expect(screen.queryByRole('button', { name: 'Shift' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Home' }))
    expect(await screen.findByRole('region', { name: 'Working' })).toBeInTheDocument()
  })
})

describe('a shift the list leaves out', () => {
  const page = (shifts: ShiftView[], selectedId: string) => {
    const bridge = createFixtureBridge(shiftSeed())
    render(<Shifts bridge={bridge} shifts={shifts} selectedId={selectedId} canStart now={Date.now()} onSelect={vi.fn()} onOpenSession={vi.fn()} onOpenSource={vi.fn()} />)
  }
  const listed = () => withShiftsPreview({}, null).shifts!.filter((s) => s.id !== 'shift-night-1')

  it('is read by its id when picked, and shows in its section, never another shift in its place', async () => {
    page(listed(), 'shift-night-1')
    expect(await screen.findByRole('article', { name: 'Export fixes' })).toBeInTheDocument()
    expect(screen.getAllByRole('article')).toHaveLength(1)
    expect(within(within(rail()).getByRole('tablist', { name: 'Past' })).getByRole('tab', { name: /Export fixes/ })).toHaveAttribute('aria-selected', 'true')
  })

  it('says it is gone when no shift has that id, and shows no other', async () => {
    page(listed(), 'no-such-shift')
    expect(await screen.findByText('This shift is gone')).toBeInTheDocument()
    expect(screen.queryByRole('article')).toBeNull()
  })
})

describe('shift links outside the Shifts tab', () => {
  it("a worker's Home card carries its shift line, which opens the shift", async () => {
    render(<App bridge={createFixtureBridge(shiftSeed())} />)
    const working = await screen.findByRole('region', { name: 'Working' })
    const line = await within(working).findByRole('button', { name: 'Shift: Working' })
    fireEvent.click(line)
    expect(await screen.findByRole('article', { name: 'Audit log pagination' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Shifts' })).toHaveAttribute('aria-selected', 'true')
  })

  it('Agents lists a working shift worker under Running now, counted on the tab, with View shift', async () => {
    render(<App bridge={createFixtureBridge(shiftSeed({ 'ui.selected': 'agents' }))} />)
    const running = await screen.findByRole('region', { name: 'Running now' })
    const row = within(running).getByRole('listitem', { name: 'Shift work in Add cursor pagination to the audit log API' })
    expect(within(row).getByText('Working')).toBeInTheDocument()
    const count = Number(within(running).getAllByText(/^\d+$/)[0]!.textContent)
    expect(within(running).getAllByRole('listitem')).toHaveLength(count)
    expect(screen.getByRole('tab', { name: /^Agents/ }).textContent).toBe(`Agents${count}`)
    fireEvent.click(within(row).getByRole('button', { name: 'View shift' }))
    expect(await screen.findByRole('article', { name: 'Audit log pagination' })).toBeInTheDocument()
  })

  it("a worker's thread says it is shift work with View shift and Take over; Take over ends the offer", async () => {
    render(<App bridge={createFixtureBridge(shiftSeed({ 'ui.selected': 'session:run:sh-w2' }))} />)
    const strip = await screen.findByRole('region', { name: 'Shift' })
    expect(strip.textContent).toBe('Shift worker·Ready for reviewView shiftTake over')
    // A worker hands nothing off itself, and takes no extra folders: + only attaches files.
    expect(screen.queryByRole('button', { name: 'Run as a shift' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Attach files' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull()
    // A reply would take it over (main's beforeContinue), and the box says so until it is taken over.
    expect(screen.getByPlaceholderText('Reply to take over')).toBeInTheDocument()
    fireEvent.click(within(strip).getByRole('button', { name: 'Take over' }))
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Shift' })).queryByRole('button', { name: 'Take over' })).toBeNull())
    expect(screen.getByRole('region', { name: 'Shift' })).toHaveTextContent('Taken over')
    expect(screen.getByPlaceholderText('Reply')).toBeInTheDocument()
  })

  it('the thread a shift was handed off from says so, and View shift opens it', async () => {
    render(<App bridge={createFixtureBridge(shiftSeed({ 'ui.selected': 'session:run:sh-src' }))} />)
    const strip = await screen.findByRole('region', { name: 'Shift' })
    expect(strip.textContent).toBe('Handed off to a shift·1 decisionView shift')
    // Not in the window's top strip.
    expect(document.querySelector('[data-strip-title]')?.textContent ?? '').not.toContain('Handed off')
    fireEvent.click(within(strip).getByRole('button', { name: 'View shift' }))
    expect(await screen.findByRole('article', { name: 'Export fixes' })).toBeInTheDocument()
  })
})

describe('Run as a shift from a thread', () => {
  const openSource = async () => {
    render(<App bridge={createFixtureBridge(shiftSeed({ 'ui.selected': 'session:run:sh-src' }))} />)
    await screen.findByRole('heading', { name: 'Fix the CSV export dropping archived rows' })
    return within(screen.getByRole('main')).findByRole('combobox', { name: 'Message' })
  }

  it("prefills from the composer's text; Cancel closes it and leaves that text in the box", async () => {
    const box = await openSource()
    fireEvent.change(box, { target: { value: 'Also cover the PDF export' } })
    fireEvent.click(screen.getByRole('button', { name: 'Run as a shift' }))
    const sheet = await screen.findByRole('dialog', { name: 'Run as a shift' })
    expect(within(sheet).getByLabelText('Title')).toHaveValue('Fix the CSV export dropping archived rows')
    expect(within(sheet).getByLabelText('Outcome')).toHaveValue('Also cover the PDF export')
    // Opening it took nothing from the box.
    expect(box).toHaveValue('Also cover the PDF export')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(within(screen.getByRole('main')).getByRole('combobox', { name: 'Message' })).toHaveValue('Also cover the PDF export')
  })

  it("with an empty box, the outcome starts from Chad's latest message, and the sheet shows where and how it runs", async () => {
    await openSource()
    fireEvent.click(screen.getByRole('button', { name: 'Run as a shift' }))
    const sheet = await screen.findByRole('dialog', { name: 'Run as a shift' })
    expect(within(sheet).getByLabelText('Outcome')).toHaveValue(
      'The CSV export drops archived rows. Keep them, stream the export instead of building it in memory, and speed up the query for big ledgers.',
    )
    expect(within(sheet).getByText('This Mac')).toBeInTheDocument()
    expect(within(sheet).getByText('Leave for review: committed locally after the check, never pushed')).toBeInTheDocument()
    expect(within(sheet).getByRole('checkbox', { name: 'Keep this Mac awake' })).toHaveAttribute('aria-checked', 'true')
    expect(within(sheet).getByText('Orbit must be running and the Mac awake to start or advance work. Closing the lid can suspend it.')).toBeInTheDocument()
    // The thread's folder is ready, and its uncommitted files are named as staying out of the workspace.
    expect(await within(sheet).findByText('Ready')).toBeInTheDocument()
    expect(within(sheet).getByText('2 uncommitted files stay out of the workspace, which starts from the last commit')).toBeInTheDocument()
    expect(within(within(sheet).getByRole('list', { name: 'Uncommitted files' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'src/export/rows.ts',
      'notes/export-todo.md',
    ])
  })

  it('a confirmed shift opens nothing new in the thread and takes the handed-off text out of the box', async () => {
    const box = await openSource()
    fireEvent.change(box, { target: { value: 'Also cover the PDF export' } })
    fireEvent.click(screen.getByRole('button', { name: 'Run as a shift' }))
    const sheet = await screen.findByRole('dialog', { name: 'Run as a shift' })
    const start = within(sheet).getByRole('button', { name: 'Start shift' })
    await waitFor(() => expect(start).toBeEnabled())
    fireEvent.click(start)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(within(screen.getByRole('main')).getByRole('combobox', { name: 'Message' })).toHaveValue(''))
  })
})
