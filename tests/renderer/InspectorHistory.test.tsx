import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { ManagedAttempt } from '../../src/shared/managedRuns'
import { useInvestigation } from '../../src/renderer/agents/FailureDetails'
import { InspectorHistory } from '../../src/renderer/agents/ManagedRunHistory'
import { managedDate } from '../../src/renderer/agents/ManagedScheduleFields'

const timeZone = 'America/Los_Angeles'
const at = Date.UTC(2026, 0, 6, 1)
const attempt = (id: string, outcome: ManagedAttempt['outcome'], minutesAgo: number): ManagedAttempt => ({
  id, outcome, at: at - minutesAgo * 60_000, trigger: 'scheduled', runId: null, sessionLink: null,
})
const completed = { ...attempt('completed', 'completed', 0), runId: 'session-1' }
const failed = { ...attempt('failed', 'failed', 1), trigger: 'manual' as const, failure: 'The selected model is unavailable.' }
const state = {
  timeZone, lastAt: null, lastAttempt: null,
  history: [completed, failed, attempt('quiet', 'quiet', 2), attempt('interrupted', 'interrupted', 3)],
}

const activity = () => within(screen.getByRole('dialog', { name: 'Run activity' }))

it('shows three recent runs and lets View all select any attempt in the supplied history', async () => {
  const openRun = vi.fn()
  const { rerender } = render(<InspectorHistory state={state} openRun={openRun} />)
  const recent = within(screen.getByRole('region', { name: 'Recent runs' }))
  expect(recent.getAllByRole('listitem')).toHaveLength(3)
  const latest = recent.getByRole('button', { name: /Parent turn completed/ })
  expect(latest.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  expect(latest.querySelector('time')).toHaveAttribute('datetime', new Date(at).toISOString())
  expect(recent.queryByRole('button', { name: /Interrupted/ })).toBeNull()

  const viewAll = recent.getByRole('button', { name: 'View all' })
  viewAll.focus()
  fireEvent.click(viewAll)
  expect(activity().getAllByRole('listitem')).toHaveLength(4)
  expect(activity().getByRole('button', { name: /Parent turn completed/, pressed: true })).toBeVisible()
  expect(activity().getByRole('button', { name: 'Open session' })).toBeVisible()

  fireEvent.click(activity().getByRole('button', { name: /Interrupted/ }))
  rerender(<InspectorHistory openRun={openRun} state={{ ...state, history: [attempt('new', 'starting', -1), ...state.history] }} />)
  const details = within(activity().getByRole('region', { name: 'Run details' }))
  expect(details.getByRole('heading')).toHaveTextContent('Interrupted')
  expect(details.getByText(managedDate(state.history[3].at, timeZone))).toBeVisible()
  expect(details.queryByRole('button', { name: 'Open session' })).toBeNull()
  fireEvent.click(activity().getByRole('button', { name: /Parent turn completed/ }))
  fireEvent.click(activity().getByRole('button', { name: 'Open session' }))
  expect(openRun).toHaveBeenCalledExactlyOnceWith('session-1')
  await waitFor(() => expect(viewAll).toHaveFocus())
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('opens a failed row directly and investigates the selected attempt using the existing action', async () => {
  const investigate = vi.fn(async () => { throw new Error('Could not start a session.') })
  const draft = { id: 'demo-agent', revision: 2 }
  const { failure, ...failedAttempt } = failed
  const snapshot = { folder: '/project', provider: 'codex' as const, history: [{ ...failed, costUsd: null, activeMs: null }] }
  function WithInvestigation() {
    const investigation = useInvestigation(investigate)
    return <InspectorHistory state={{ ...state, history: [completed, failedAttempt] }} draft={draft}
      investigation={investigation} snapshot={snapshot} />
  }
  render(<WithInvestigation />)
  const failedRow = screen.getByRole('button', { name: /Failed/ })
  fireEvent.click(failedRow)
  expect(activity().getByRole('button', { name: /Failed/, pressed: true })).toBeVisible()
  const details = within(activity().getByRole('region', { name: 'Failure details' }))
  expect(details.getByText(failure)).toBeVisible()
  expect(details.getByText(/Manual/)).toBeVisible()
  fireEvent.click(details.getByRole('button', { name: 'Investigate' }))
  expect(investigate).toHaveBeenCalledExactlyOnceWith(draft, failed.id)
  expect(await details.findByRole('alert')).toHaveTextContent('Could not start a session.')
  fireEvent.keyDown(activity().getByRole('button', { name: 'Close run activity' }), { key: 'Escape' })
  await waitFor(() => expect(failedRow).toHaveFocus())
})

it('supports legacy attempts and failures without saved details or investigation', () => {
  const { rerender } = render(<InspectorHistory state={{ ...state, history: [], lastAt: at, lastAttempt: 'sent' }} />)
  expect(screen.getByRole('region', { name: 'Last attempt' })).toHaveTextContent('Sent to session')
  expect(screen.queryByRole('button', { name: 'View all' })).toBeNull()

  rerender(<InspectorHistory state={{ ...state, history: [attempt('old-failure', 'failed', 0)] }} />)
  fireEvent.click(screen.getByRole('button', { name: /Failed/ }))
  const details = within(activity().getByRole('region', { name: 'Failure details' }))
  expect(details.getByText(/didn’t record an error/)).toBeVisible()
  expect(details.queryByRole('button', { name: 'Investigate' })).toBeNull()
})

it('does not redirect activity actions to a different run when the selected attempt expires', () => {
  const { rerender } = render(<InspectorHistory state={state} openRun={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: /Failed/ }))
  rerender(<InspectorHistory state={{ ...state, history: [completed] }} openRun={vi.fn()} />)
  expect(activity().getByRole('status')).toHaveTextContent('no longer in history')
  expect(activity().queryByRole('button', { name: 'Open session' })).toBeNull()
  fireEvent.click(activity().getByRole('button', { name: /Parent turn completed/ }))
  expect(activity().getByRole('button', { name: 'Open session' })).toBeVisible()
})

it('returns focus to View all if the opened run leaves the three-row preview', async () => {
  const { rerender } = render(<InspectorHistory state={state} />)
  const viewAll = screen.getByRole('button', { name: 'View all' })
  fireEvent.click(screen.getByRole('button', { name: /No new Slack messages/ }))
  rerender(<InspectorHistory state={{ ...state, history: [attempt('new', 'starting', -1), ...state.history] }} />)
  expect(activity().getByRole('button', { name: /No new Slack messages/, pressed: true })).toBeVisible()
  fireEvent.keyDown(activity().getByRole('button', { name: 'Close run activity' }), { key: 'Escape' })
  await waitFor(() => expect(viewAll).toHaveFocus())
})
