import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { ScheduleSettings } from '../../src/renderer/ScheduleSettings'
import { WeekHoursProvider } from '../../src/renderer/usage/useWeekHours'
import { SCHEDULE_KEY } from '../../src/shared/schedule'
import type { WeekHours } from '../../src/shared/schedule'

const HOUR = 3_600_000
const SYSTEM_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone
const HOURS: WeekHours = { weekStart: Date.parse('2026-11-30T08:00:00Z'), agentMs: 61 * HOUR, humanMs: 24 * HOUR, ratio: 61 / 24, previousRatio: null }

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
  it('shows the default schedule in the system timezone and this week\'s hours', async () => {
    setup()
    expect(await group().findByText('Agents 61h · You 24h · 2.5x')).toBeInTheDocument()
    expect(within(group().getByRole('group', { name: 'Work days' })).getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat',
    ])
    expect(pressed()).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri'])
    expect(time('Start').value).toBe('09:00')
    expect(time('End').value).toBe('17:00')
    expect(group().getByRole('button', { name: /^Time zone:/ })).toHaveAccessibleName(`Time zone: ${SYSTEM_TZ.replace(/_/g, ' ')}`)
  })

  it('reads a stored schedule', async () => {
    setup({ [SCHEDULE_KEY]: JSON.stringify({ days: [0, 6], start: '07:30', end: '12:00', timeZone: 'Asia/Tokyo' }) })
    await waitFor(() => expect(time('Start').value).toBe('07:30'))
    expect(time('End').value).toBe('12:00')
    expect(pressed()).toEqual(['Sun', 'Sat'])
    expect(group().getByRole('button', { name: /^Time zone:/ })).toHaveAccessibleName('Time zone: Asia/Tokyo')
  })

  it('saves Tue to Thu, 10:00 to 16:00, as JSON, and reads the hours again', async () => {
    const { bridge, hoursGet } = setup()
    await group().findByText('Agents 61h · You 24h · 2.5x')
    const before = hoursGet.mock.calls.length
    fireEvent.click(day('Mon'))
    await waitFor(() => expect(pressed()).toEqual(['Tue', 'Wed', 'Thu', 'Fri']))
    fireEvent.click(day('Fri'))
    fireEvent.change(time('Start'), { target: { value: '10:00' } })
    fireEvent.change(time('End'), { target: { value: '16:00' } })
    await waitFor(async () => expect(await stored(bridge)).toEqual({ days: [2, 3, 4], start: '10:00', end: '16:00', timeZone: SYSTEM_TZ }))
    await waitFor(() => expect(hoursGet.mock.calls.length).toBeGreaterThan(before))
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
    await group().findByText('Agents 61h · You 24h · 2.5x')
    const zone = SYSTEM_TZ === 'Europe/Lisbon' ? 'Europe/Paris' : 'Europe/Lisbon'
    fireEvent.click(group().getByRole('button', { name: /^Time zone:/ }))
    fireEvent.click(screen.getByRole('option', { name: zone }))
    await waitFor(async () => expect((await stored(bridge)).timeZone).toBe(zone))
    expect(group().getByRole('button', { name: /^Time zone:/ })).toHaveAccessibleName(`Time zone: ${zone}`)
  })

  it('shows n/a for the ratio before any scheduled time has passed', async () => {
    setup({}, { weekStart: HOURS.weekStart, agentMs: 3 * HOUR, humanMs: 0, ratio: null, previousRatio: null })
    expect(await group().findByText('Agents 3h · You 0m · n/a')).toBeInTheDocument()
  })
})
