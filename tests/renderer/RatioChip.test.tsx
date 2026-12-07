import { act, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import { createFixtureBridge } from '../../src/renderer/fixtures/goals.fixture'
import { AgentsProvider, useAgents } from '../../src/renderer/state/useAgents'
import { RatioChip } from '../../src/renderer/usage/RatioChip'
import { WeekHoursProvider } from '../../src/renderer/usage/useWeekHours'
import { everyAgent, HIDDEN_KEY } from '../../src/shared/agents'
import { SCHEDULE_KEY, type WeekHours } from '../../src/shared/schedule'
import type { FixtureBridge } from '../../src/renderer/fixtures/goals.fixture'
import { pollUntil, tooltipOf } from './tooltip'

const HOUR = 3_600_000
/** Two days ago at 4:00 PM local, as the week's start, named by its weekday. */
const start = new Date()
start.setDate(start.getDate() - 2)
start.setHours(16, 0, 0, 0)
const WEEK_START = start.getTime()
const SINCE = `since ${start.toLocaleDateString('en-US', { weekday: 'short' })} 4:00 PM`
const HOURS: WeekHours = { weekStart: WEEK_START, agentMs: 61 * HOUR, humanMs: 24 * HOUR, ratio: 61 / 24 }

function Detected({ children }: { children: ReactNode }) {
  return useAgents().detected ? <>{children}</> : null
}

function renderChip(hours: WeekHours, settings: Record<string, string> = {}, ui: ReactNode = <RatioChip />) {
  const bridge = createFixtureBridge({ settings, agents: everyAgent('installed'), hours })
  render(
    <AgentsProvider bridge={bridge}>
      <WeekHoursProvider bridge={bridge}>
        <Detected>{ui}</Detected>
      </WeekHoursProvider>
    </AgentsProvider>,
  )
  return bridge
}

const chip = () => screen.getByRole('group', { name: /hours/ })

describe('RatioChip', () => {
  it('shows the ratio to one decimal, and agents and your hours since the week began on hover', async () => {
    renderChip(HOURS)
    await pollUntil(() => expect(chip()).toHaveTextContent('2.5x'))
    expect(chip()).toHaveAccessibleName('Agents worked 2.5x your hours this week')
    const tip = tooltipOf(chip())!
    expect(tip).toContain(`Agents 61h · You 24h this week, ${SINCE}`)
  })

  it('shows n/a before any scheduled time has passed, and agent hours still', async () => {
    renderChip({ weekStart: WEEK_START, agentMs: 3 * HOUR, humanMs: 0, ratio: null })
    await pollUntil(() => expect(chip()).toHaveTextContent('n/a'))
    expect(chip()).toHaveAccessibleName('Agents and your hours this week: no ratio yet')
    const tip = tooltipOf(chip())!
    expect(tip).toContain(`Agents 3h · You 0m this week, ${SINCE}`)
    expect(tip).toContain('None of your scheduled work time has passed yet this week.')
  })

  it('says Gemini sessions outside Orbit are not counted while Gemini shows', async () => {
    renderChip(HOURS)
    await pollUntil(() => expect(chip()).toHaveTextContent('2.5x'))
    expect(tooltipOf(chip())).toContain('Gemini sessions outside Orbit are not counted.')
  })

  it('leaves out the Gemini line when Gemini is hidden', async () => {
    renderChip(HOURS, { [HIDDEN_KEY]: '["gemini"]' })
    await pollUntil(() => expect(chip()).toHaveTextContent('2.5x'))
    expect(tooltipOf(chip())).not.toContain('Gemini')
  })

  it('reads the hours again on a usage or schedule change, and every minute', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const bridge: FixtureBridge = renderChip(HOURS)
      const get = vi.fn(async () => HOURS)
      bridge.hours.get = get
      await pollUntil(() => expect(chip()).toHaveTextContent('2.5x'))
      act(() => bridge.setUsage({}))
      await pollUntil(() => expect(get).toHaveBeenCalledTimes(1))
      await act(() => bridge.settings.set(SCHEDULE_KEY, '{}'))
      await pollUntil(() => expect(get).toHaveBeenCalledTimes(2))
      // Another setting is not the schedule.
      await act(() => bridge.settings.set('ui.layout', 'left'))
      await act(async () => vi.advanceTimersByTime(60_000))
      await pollUntil(() => expect(get).toHaveBeenCalledTimes(3))
    } finally {
      vi.useRealTimers()
    }
  })

  it('sits at the end of the composer pickers, starting and replying', async () => {
    const settings = createFixtureBridge().settings
    renderChip(
      HOURS,
      {},
      <>
        <SessionComposer mode={{ kind: 'start', onStart: async () => {}, folders: async () => ['/w'], chooseFolder: async () => null, settings }} />
        <SessionComposer mode={{ kind: 'reply', model: null, provider: 'claude', folder: '/w', onReply: async () => {} }} />
      </>,
    )
    await pollUntil(() => expect(screen.getAllByRole('group', { name: /hours/ })).toHaveLength(2))
    const chips = screen.getAllByRole('group', { name: /hours/ })
    screen.getAllByRole('button', { name: 'Attach files' }).forEach((attach, i) => {
      // In the attach button's row, last in it: its group at the row's right end (shared with a reply's session cost),
      // and last in that group.
      const end = chips[i]!.parentElement!
      expect(end.parentElement).toBe(attach.parentElement)
      expect(end.nextElementSibling).toBeNull()
      expect(chips[i]!.nextElementSibling).toBeNull()
    })
  })

  it('shows nothing outside a WeekHoursProvider', () => {
    render(<RatioChip />)
    expect(screen.queryByRole('group', { name: /hours/ })).toBeNull()
  })
})
