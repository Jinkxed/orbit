import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { ScheduleSettings } from '../../src/renderer/settings/ScheduleSettings'
import { WeekHoursProvider } from '../../src/renderer/usage/useWeekHours'
import { defaultSchedule, SCHEDULE_KEY } from '../../src/shared/schedule'
import type { WeekHours } from '../../src/shared/schedule'

const HOUR = 3_600_000
const SYSTEM_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone
const HOURS: WeekHours = { asOf: new Date(2026, 11, 12, 12).getTime(), timeZone: defaultSchedule().timeZone, agentMs: 60 * HOUR, previousAgentMs: 80 * HOUR }

function setup(settings: Record<string, string> = {}, hours: WeekHours = HOURS) {
  const bridge = createFixtureBridge({ settings, hours })
  const get = vi.spyOn(bridge.hours, 'get')
  render(
    <WeekHoursProvider bridge={bridge}>
      <ScheduleSettings settings={bridge.settings} />
    </WeekHoursProvider>,
  )
  return { bridge, hoursGet: get }
}

const group = () => within(screen.getByRole('group', { name: 'Schedule' }))
const day = (name: string) => within(group().getByRole('group', { name: 'Work days' })).getByRole('button', { name })
const pressed = () =>
  within(group().getByRole('group', { name: 'Work days' }))
    .getAllByRole('button')
    .filter((b) => b.getAttribute('aria-pressed') === 'true')
    .map((b) => b.textContent)
const time = (name: 'Start' | 'End') => group().getByLabelText(name) as HTMLInputElement
const stored = async (bridge: ReturnType<typeof setup>['bridge']) => JSON.parse((await bridge.settings.get(SCHEDULE_KEY)) ?? 'null')

describe('ScheduleSettings', () => {
  it('counts lunch and holds long weeks as drafts until either hours or days fit', async () => {
    const schedule = { ...defaultSchedule(), end: '18:00' }
    const { bridge, hoursGet } = setup({ [SCHEDULE_KEY]: JSON.stringify(schedule) })
    expect(await group().findByText(/40h per week after a 1-hour lunch/)).toBeInTheDocument()
    expect(await group().findByText('This week · 60h agent / 40h scheduled')).toBeInTheDocument()
    const scans = hoursGet.mock.calls.length
    fireEvent.change(time('End'), { target: { value: '19:00' } })
    expect(group().getByRole('alert')).toHaveTextContent('40 hours')
    expect(await stored(bridge)).toEqual(schedule)
    fireEvent.click(day('Fri'))
    await waitFor(async () => expect(await stored(bridge)).toEqual({ ...schedule, days: [1, 2, 3, 4], end: '19:00' }))
    fireEvent.click(day('Fri'))
    expect(group().getByRole('alert')).toHaveTextContent('40 hours')
    expect((await stored(bridge)).days).toEqual([1, 2, 3, 4])
    fireEvent.change(time('End'), { target: { value: '18:00' } })
    await waitFor(async () => expect(await stored(bridge)).toEqual(schedule))
    expect(group().queryByRole('alert')).toBeNull()
    expect(hoursGet.mock.calls.length).toBe(scans)
  })

  it('offers the default schedule without counting it until saved', async () => {
    setup()
    expect(await group().findByRole('button', { name: 'Use this schedule' })).toBeInTheDocument()
    expect(group().queryByText(/This week/)).toBeNull()
    expect(within(group().getByRole('group', { name: 'Work days' })).getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat',
    ])
    expect(pressed()).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri'])
    expect(time('Start').value).toBe('09:00')
    expect(time('End').value).toBe('17:00')
    expect(group().getByRole('button', { name: /^Time zone:/ })).toHaveAccessibleName(`Time zone: ${SYSTEM_TZ.replace(/_/g, ' ')}`)
  })

  it('uses the saved weekly schedule without offering obsolete weekly adjustments', async () => {
    setup({ [SCHEDULE_KEY]: JSON.stringify(defaultSchedule()) })
    expect(await group().findByText('This week · 60h agent / 40h scheduled')).toBeInTheDocument()
    expect(group().queryByLabelText('Eligible hours')).not.toBeInTheDocument()
    expect(group().queryByLabelText('Planned leave (hours)')).not.toBeInTheDocument()
  })

  it('reads a stored schedule', async () => {
    setup({ [SCHEDULE_KEY]: JSON.stringify({ days: [0, 6], start: '07:30', end: '12:00', timeZone: 'Asia/Tokyo' }) })
    await waitFor(() => expect(time('Start').value).toBe('07:30'))
    expect(time('End').value).toBe('12:00')
    expect(pressed()).toEqual(['Sun', 'Sat'])
    expect(group().getByRole('button', { name: /^Time zone:/ })).toHaveAccessibleName('Time zone: Asia/Tokyo')
  })

  it('saves Tue to Thu, 10:00 to 16:00, as JSON, independently of usage', async () => {
    const { bridge, hoursGet } = setup()
    await group().findByRole('button', { name: 'Use this schedule' })
    const before = hoursGet.mock.calls.length
    fireEvent.click(day('Mon'))
    await waitFor(() => expect(pressed()).toEqual(['Tue', 'Wed', 'Thu', 'Fri']))
    fireEvent.click(day('Fri'))
    fireEvent.change(time('Start'), { target: { value: '10:00' } })
    fireEvent.change(time('End'), { target: { value: '16:00' } })
    await waitFor(async () => expect(await stored(bridge)).toEqual({ days: [2, 3, 4], start: '10:00', end: '16:00', timeZone: SYSTEM_TZ }))
    expect(await group().findByText('This week 3.33× · Last week 4.44×')).toBeInTheDocument()
    expect(hoursGet.mock.calls.length).toBe(before)
  })

  it('an end before the start says so inline and saves nothing until it is fixed', async () => {
    const { bridge } = setup()
    await waitFor(() => expect(time('End').value).toBe('17:00'))
    fireEvent.change(time('End'), { target: { value: '08:00' } })
    expect(await group().findByRole('alert')).toHaveTextContent('End must be after start')
    expect(time('End').value).toBe('08:00')
    expect(await bridge.settings.get(SCHEDULE_KEY)).toBeNull()
    // An equal time is no better.
    fireEvent.change(time('End'), { target: { value: '09:00' } })
    expect(await bridge.settings.get(SCHEDULE_KEY)).toBeNull()
    fireEvent.change(time('End'), { target: { value: '18:00' } })
    await waitFor(async () => expect((await stored(bridge)).end).toBe('18:00'))
    expect(group().queryByRole('alert')).not.toBeInTheDocument()
  })

  it('picking a time zone saves it', async () => {
    const { bridge } = setup()
    await group().findByRole('button', { name: 'Use this schedule' })
    const zone = SYSTEM_TZ === 'Europe/Lisbon' ? 'Europe/Paris' : 'Europe/Lisbon'
    fireEvent.click(group().getByRole('button', { name: /^Time zone:/ }))
    fireEvent.click(screen.getByRole('option', { name: zone }))
    await waitFor(async () => expect((await stored(bridge)).timeZone).toBe(zone))
    expect(group().getByRole('button', { name: /^Time zone:/ })).toHaveAccessibleName(`Time zone: ${zone}`)
  })

  it('retries both failed schedule reads and restores the saved hours without a write', async () => {
    const schedule = { ...defaultSchedule(), end: '15:00' }
    const bridge = createFixtureBridge({ settings: { [SCHEDULE_KEY]: JSON.stringify(schedule) }, hours: HOURS })
    vi.spyOn(bridge.settings, 'get').mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'))
    const set = vi.spyOn(bridge.settings, 'set')
    render(
      <WeekHoursProvider bridge={bridge}>
        <ScheduleSettings settings={bridge.settings} />
      </WeekHoursProvider>,
    )
    expect(await group().findByRole('alert')).toHaveTextContent('offline')
    fireEvent.click(group().getByRole('button', { name: 'Try again' }))
    expect(await group().findByText('This week · 60h agent / 30h scheduled')).toBeInTheDocument()
    expect(await group().findByLabelText('End')).toHaveValue('15:00')
    expect(group().queryByRole('alert')).toBeNull()
    expect(set).not.toHaveBeenCalled()
  })

  it('shows the weekly ratios without a footnote or change for partial records', async () => {
    setup({ [SCHEDULE_KEY]: JSON.stringify(defaultSchedule()) }, { ...HOURS, partial: true })
    expect(await group().findByText('This week 1.50× · Last week 2.00×')).toBeInTheDocument()
    expect(group().queryByText(/\*|incomplete|Outside Orbit|missing/i)).not.toBeInTheDocument()
    expect(group().queryByText(/% vs/)).not.toBeInTheDocument()
  })
})
