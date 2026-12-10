import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import type { FixtureSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { ShiftSheet, type ShiftSource } from '../../src/renderer/shifts/ShiftSheet'
import { SCHEDULE_KEY } from '../../src/shared/schedule'
import { PINNED_PATH_CHARS, type ShiftReadiness } from '../../src/shared/shifts'

const LEDGER = '/Users/you/work/ledger'
const SOURCE: ShiftSource = { runId: 'sh-src', folder: LEDGER, title: 'Fix the CSV export', outcome: 'Keep archived rows in the export' }
const READY: ShiftReadiness = { reason: null, uncommitted: [] }

/** The sheet on a fixture bridge whose folders read as `readiness` says, with its callbacks spied. */
function showSheet({ source = SOURCE, readiness = { [LEDGER]: READY }, settings = {} }: { source?: ShiftSource | null; readiness?: FixtureSeed['shiftReadiness']; settings?: Record<string, string> } = {}) {
  const bridge = createFixtureBridge({ shiftReadiness: readiness, settings })
  const onConfirmed = vi.fn()
  const onClose = vi.fn()
  render(<ShiftSheet bridge={bridge} source={source} onConfirmed={onConfirmed} onClose={onClose} />)
  const sheet = screen.getByRole('dialog')
  return { bridge, onConfirmed, onClose, sheet, start: within(sheet).getByRole('button', { name: 'Start shift' }) }
}

describe('the handoff sheet', () => {
  it('starts from the thread, cuts off at the next workday start by default, and keeps the Mac awake', async () => {
    const { sheet, start } = showSheet()
    expect(sheet).toHaveAccessibleName('Run as a shift')
    expect(within(sheet).getByLabelText('Title')).toHaveValue('Fix the CSV export')
    expect(within(sheet).getByLabelText('Outcome')).toHaveValue('Keep archived rows in the export')
    expect(within(sheet).getByRole('radio', { name: 'Night Shift' })).toHaveAttribute('aria-checked', 'true')
    // The default schedule (weekdays from 09:00) gives the next workday start, editable.
    const cutoff = within(sheet).getByLabelText('Stop starting work at')
    await waitFor(() => expect((cutoff as HTMLInputElement).value).toMatch(/T09:00$/))
    expect(within(sheet).getByRole('checkbox', { name: 'Keep this Mac awake' })).toHaveAttribute('aria-checked', 'true')
    await waitFor(() => expect(start).toBeEnabled())
  })

  it('keeps Start shift off, saying why, until every required field is there', async () => {
    const { sheet, start } = showSheet()
    await waitFor(() => expect(start).toBeEnabled())
    fireEvent.change(within(sheet).getByLabelText('Title'), { target: { value: '  ' } })
    expect(within(sheet).getByText('Add a title')).toBeInTheDocument()
    expect(start).toBeDisabled()
    fireEvent.change(within(sheet).getByLabelText('Title'), { target: { value: 'Export fixes' } })
    fireEvent.change(within(sheet).getByLabelText('Outcome'), { target: { value: '' } })
    expect(within(sheet).getByText('Add the outcome: what done looks like')).toBeInTheDocument()
    expect(start).toBeDisabled()
    fireEvent.change(within(sheet).getByLabelText('Outcome'), { target: { value: 'Keep archived rows' } })
    // Orbit reads a pin from the chosen folder, where the worker and its check work: the field says so.
    expect(within(sheet).getByLabelText(/^Pinned paths/)).toHaveAttribute('placeholder', 'One per line, relative to the folder')
    fireEvent.change(within(sheet).getByLabelText(/^Pinned paths/), { target: { value: 'tests/export\n../elsewhere' } })
    expect(within(sheet).getByText('A pinned path must be inside the project: ../elsewhere')).toBeInTheDocument()
    expect(start).toBeDisabled()
    // A pin longer than main takes keeps Start off with why, never a confirm main refuses as an invalid shift.
    fireEvent.change(within(sheet).getByLabelText(/^Pinned paths/), { target: { value: `tests/export\ntests/${'x'.repeat(PINNED_PATH_CHARS)}` } })
    expect(within(sheet).getByText('A pinned path is longer than Orbit takes')).toBeInTheDocument()
    expect(start).toBeDisabled()
    fireEvent.change(within(sheet).getByLabelText(/^Pinned paths/), { target: { value: 'tests/export' } })
    // While I'm away takes a time today, which must still be ahead.
    fireEvent.click(within(sheet).getByRole('radio', { name: "While I'm away" }))
    fireEvent.change(within(sheet).getByLabelText('Stop starting work at, today'), { target: { value: '00:00' } })
    expect(within(sheet).getByText('"Stop starting work at" must be later than now')).toBeInTheDocument()
    expect(start).toBeDisabled()
    // Back to Night Shift: its cutoff is as it was, and the draft is valid again.
    fireEvent.click(within(sheet).getByRole('radio', { name: 'Night Shift' }))
    await waitFor(() => expect(start).toBeEnabled())
  })

  it('with no workdays in the schedule, asks when to stop starting work', async () => {
    const { sheet, start } = showSheet({ settings: { [SCHEDULE_KEY]: JSON.stringify({ days: [], start: '09:00', end: '17:00' }) } })
    expect(await within(sheet).findByText('Your schedule has no workdays, so pick when it stops starting work')).toBeInTheDocument()
    expect(within(sheet).getByText('Choose when to stop starting work')).toBeInTheDocument()
    expect(start).toBeDisabled()
    const later = new Date(Date.now() + 26 * 3_600_000)
    const pad = (n: number) => String(n).padStart(2, '0')
    fireEvent.change(within(sheet).getByLabelText('Stop starting work at'), {
      target: { value: `${later.getFullYear()}-${pad(later.getMonth() + 1)}-${pad(later.getDate())}T${pad(later.getHours())}:${pad(later.getMinutes())}` },
    })
    await waitFor(() => expect(start).toBeEnabled())
    expect(within(sheet).queryByText(/no workdays/)).toBeNull()
  })

  it('a folder that cannot hold a workspace reads Needs setup with the step to take, and Start shift stays off', async () => {
    const { sheet, start } = showSheet({ readiness: { [LEDGER]: { reason: 'Make a first commit in this folder', uncommitted: [] } } })
    expect(await within(sheet).findByText('Needs setup: Make a first commit in this folder')).toBeInTheDocument()
    expect(within(sheet).queryByText('Ready')).toBeNull()
    expect(start).toBeDisabled()
  })

  it('a readiness read that fails says so as Needs setup, as a folder that cannot hold a workspace does', async () => {
    const bridge = createFixtureBridge({})
    vi.spyOn(bridge.shifts, 'readiness').mockRejectedValue(new Error('git is not installed'))
    render(<ShiftSheet bridge={bridge} source={SOURCE} onConfirmed={vi.fn()} onClose={vi.fn()} />)
    const sheet = screen.getByRole('dialog')
    expect(await within(sheet).findByText('Needs setup: git is not installed')).toBeInTheDocument()
    expect(within(sheet).queryByText('Ready')).toBeNull()
    expect(within(sheet).getByRole('button', { name: 'Start shift' })).toBeDisabled()
  })

  it('names up to six uncommitted files as staying out of the workspace, then counts the rest', async () => {
    const files = Array.from({ length: 8 }, (_, i) => `src/file${i + 1}.ts`)
    const { sheet } = showSheet({ readiness: { [LEDGER]: { ...READY, uncommitted: files } } })
    expect(await within(sheet).findByText('Ready')).toBeInTheDocument()
    expect(within(sheet).getByText('8 uncommitted files stay out of the workspace, which starts from the last commit')).toBeInTheDocument()
    expect(within(within(sheet).getByRole('list', { name: 'Uncommitted files' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      ...files.slice(0, 6),
      'and 2 more',
    ])
  })

  it('a new shift has no thread behind it: an empty title and a folder to choose', async () => {
    const { sheet, start } = showSheet({ source: null })
    expect(sheet).toHaveAccessibleName('New shift')
    fireEvent.change(within(sheet).getByLabelText('Title'), { target: { value: 'Dates' } })
    fireEvent.change(within(sheet).getByLabelText('Outcome'), { target: { value: 'Upgrade the date library' } })
    await waitFor(() => expect(within(sheet).getByText('Choose a folder')).toBeInTheDocument())
    expect(start).toBeDisabled()
    expect(within(sheet).queryByText('Ready')).toBeNull()
  })

  it('confirms the draft as typed, from now, linked to the thread', async () => {
    const { sheet, start, bridge, onConfirmed } = showSheet()
    const confirm = vi.spyOn(bridge.shifts, 'confirm')
    fireEvent.change(within(sheet).getByLabelText('Context'), { target: { value: 'Totals must not change' } })
    fireEvent.change(within(sheet).getByLabelText('Decisions to hold'), { target: { value: 'How archived rows count\n\n  Column order  ' } })
    fireEvent.change(within(sheet).getByLabelText('Check command'), { target: { value: 'pnpm vitest run tests/export' } })
    fireEvent.click(within(sheet).getByRole('checkbox', { name: 'Keep this Mac awake' }))
    await waitFor(() => expect(start).toBeEnabled())
    const before = Date.now()
    fireEvent.click(start)
    await waitFor(() => expect(onConfirmed).toHaveBeenCalledTimes(1))
    const draft = confirm.mock.calls[0]![0]
    expect(draft).toMatchObject({
      title: 'Fix the CSV export',
      preset: 'night',
      keepAwake: false,
      sourceRunId: 'sh-src',
      folder: LEDGER,
      brief: { outcome: 'Keep archived rows in the export', context: 'Totals must not change', reserved: ['How archived rows count', 'Column order'], check: 'pnpm vitest run tests/export', pinned: [] },
    })
    expect(draft.model).toBeTruthy()
    expect(draft.startsAt).toBeGreaterThanOrEqual(before)
    expect(draft.stopStartingAt).toBeGreaterThan(draft.startsAt)
  })

  it('a refused confirm says why inline and keeps everything typed', async () => {
    const { sheet, start, bridge, onConfirmed, onClose } = showSheet()
    vi.spyOn(bridge.shifts, 'confirm').mockRejectedValue(new Error('Codex is not signed in'))
    fireEvent.change(within(sheet).getByLabelText('Context'), { target: { value: 'Totals must not change' } })
    await waitFor(() => expect(start).toBeEnabled())
    fireEvent.click(start)
    expect(await within(sheet).findByRole('alert')).toHaveTextContent('Codex is not signed in')
    expect(screen.getByRole('dialog')).toBe(sheet)
    expect(within(sheet).getByLabelText('Context')).toHaveValue('Totals must not change')
    expect(within(sheet).getByLabelText('Title')).toHaveValue('Fix the CSV export')
    expect(onConfirmed).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('Cancel closes it without confirming anything', () => {
    const { sheet, bridge, onClose } = showSheet()
    const confirm = vi.spyOn(bridge.shifts, 'confirm')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(confirm).not.toHaveBeenCalled()
  })
})
