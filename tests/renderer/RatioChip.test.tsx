import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { RatioChip } from '../../src/renderer/usage/RatioChip'
import { formatMoment } from '../../src/renderer/usage/format'
import { WeekHoursProvider } from '../../src/renderer/usage/useWeekHours'
import { SCHEDULE_KEY, type WeekHours } from '../../src/shared/schedule'
import type { FixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { pollUntil, tooltipOf } from './tooltip'

// The chip's hover words, spied on: each call is a render of the chip (its tooltip names when the week began).
vi.mock('../../src/renderer/usage/format', async (original) => {
  const real = await original<typeof import('../../src/renderer/usage/format')>()
  return { ...real, formatMoment: vi.fn(real.formatMoment) }
})

const HOUR = 3_600_000
/** Two days ago at 4:00 PM local, as the week's start, named by its weekday. */
const start = new Date()
start.setDate(start.getDate() - 2)
start.setHours(16, 0, 0, 0)
const WEEK_START = start.getTime()
const SINCE = `since ${start.toLocaleDateString('en-US', { weekday: 'short' })} 4:00 PM`
const HOURS: WeekHours = { weekStart: WEEK_START, agentMs: 61 * HOUR, humanMs: 24 * HOUR, ratio: 61 / 24, previousRatio: 1.8 }
const REPLY = { kind: 'reply', model: null, provider: 'claude', folder: '/w', onReply: async () => {} } as const

function renderChip(hours: WeekHours, ui: ReactNode = <RatioChip />) {
  const bridge = createFixtureBridge({ hours })
  render(<WeekHoursProvider bridge={bridge}>{ui}</WeekHoursProvider>)
  return bridge
}

const chip = () => screen.getByRole('group', { name: /hours/ })

describe('RatioChip', () => {
  it('shows the ratio to one decimal, and agents and your hours since the week began on hover', async () => {
    renderChip(HOURS)
    await pollUntil(() => expect(chip()).toHaveTextContent('2.5x'))
    expect(chip()).toHaveAccessibleName('Agents worked 2.5x your hours this week')
    const tip = tooltipOf(chip())!
    expect(tip).toContain('This week 2.5x · Last week 1.8x')
    expect(tip).toContain(`Agents 61h · You 24h ${SINCE}`)
    expect(tip).not.toContain('Gemini')
  })

  it('shows n/a before any scheduled time has passed, and agent hours still', async () => {
    renderChip({ weekStart: WEEK_START, agentMs: 3 * HOUR, humanMs: 0, ratio: null, previousRatio: null })
    await pollUntil(() => expect(chip()).toHaveTextContent('n/a'))
    expect(chip()).toHaveAccessibleName('Agents and your hours this week: no ratio yet')
    const tip = tooltipOf(chip())!
    expect(tip).toContain('This week n/a · Last week n/a')
    expect(tip).toContain(`Agents 3h · You 0m ${SINCE}`)
    expect(tip).toContain('None of your scheduled work time has passed yet this week.')
  })

  it('keeps a zero last-week ratio visible before scheduled time starts this week', async () => {
    renderChip({ ...HOURS, humanMs: 0, ratio: null, previousRatio: 0 })
    await pollUntil(() => expect(tooltipOf(chip())).toContain('This week n/a · Last week 0.0x'))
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

  it("sits in the composer row's right end, before Send, apart from the controls that wrap, starting and replying", async () => {
    const settings = createFixtureBridge().settings
    renderChip(
      HOURS,
      <>
        <SessionComposer mode={{ kind: 'start', onStart: async () => {}, folders: async () => ['/w'], chooseFolder: async () => null, settings }} />
        <SessionComposer mode={REPLY} />
      </>,
    )
    await pollUntil(() => expect(screen.getAllByRole('group', { name: /hours/ })).toHaveLength(2))
    const chips = screen.getAllByRole('group', { name: /hours/ })
    // The `+` button: a menu where folders can be added (starting), the file picker alone where not (this reply).
    const sends = screen.getAllByRole('button', { name: 'Send' })
    screen.getAllByRole('button', { name: /^(Add|Attach files)$/ }).forEach((plus, i) => {
      // Its group (shared with a reply's session cost) leads the row's right end, which holds Send, and is last in it.
      const end = chips[i]!.parentElement!
      const right = end.parentElement!
      expect(right.firstElementChild).toBe(end)
      expect(right).toContainElement(sends[i]!)
      expect(chips[i]!.nextElementSibling).toBeNull()
      // That end sits beside the controls (the + button and the pickers, which may wrap), never among them.
      const row = right.parentElement!
      expect(row).toContainElement(plus)
      expect(right).not.toContainElement(plus)
    })
  })

  it('typing in the composer never renders it again, while a new read of the hours still shows', async () => {
    const bridge = renderChip(HOURS, <SessionComposer mode={REPLY} />)
    await pollUntil(() => expect(chip()).toHaveTextContent('2.5x'))
    const before = vi.mocked(formatMoment).mock.calls.length
    const box = screen.getByRole('combobox', { name: 'Message' })
    for (const text of ['F', 'Fi', 'Fix', 'Fix t', 'Fix the', 'Fix the build']) fireEvent.change(box, { target: { value: text } })
    expect(box).toHaveValue('Fix the build')
    expect(vi.mocked(formatMoment).mock.calls.length).toBe(before)
    // Memoized on its hours, not frozen: the next read's ratio shows.
    bridge.hours.get = async () => ({ ...HOURS, humanMs: 30 * HOUR, ratio: 61 / 30 })
    act(() => bridge.setUsage({}))
    await pollUntil(() => expect(chip()).toHaveTextContent('2.0x'))
  })

  it('shows nothing outside a WeekHoursProvider', () => {
    render(<RatioChip />)
    expect(screen.queryByRole('group', { name: /hours/ })).toBeNull()
  })
})
