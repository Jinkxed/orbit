import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { UsageCorner } from '../../src/renderer/usage/UsageCorner'
import { UsageProvider } from '../../src/renderer/usage/useUsage'
import { WeekHoursProvider } from '../../src/renderer/usage/useWeekHours'
import type { WeekHours } from '../../src/shared/schedule'
import type { FixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { pollUntil, tooltipOf } from './tooltip'

const HOUR = 3_600_000
const HOURS: WeekHours = { agentMs: 136.8 * HOUR, previousAgentMs: 112.4 * HOUR }
const REPLY = { kind: 'reply', model: null, provider: 'claude', folder: '/w', onReply: async () => {} } as const

function renderChip(hours: WeekHours, composers?: ReactNode) {
  const bridge = createFixtureBridge({ hours })
  render(
    <WeekHoursProvider bridge={bridge}>
      <UsageProvider bridge={bridge}>
        {composers}
        <UsageCorner />
      </UsageProvider>
    </WeekHoursProvider>,
  )
  return bridge
}

const chip = () => screen.getByRole('group', { name: /Last 7 days/ })

describe('RatioChip', () => {
  it('shows both rolling ratios and their change on hover', async () => {
    renderChip(HOURS)
    await pollUntil(() => expect(chip()).toHaveTextContent('3.42×'))
    expect(chip()).toHaveAccessibleName('Last 7 days 3.42× · Previous 7 days 2.81×. Agents 136h 48m · Human baseline 40h. +21.7% vs previous 7 days')
    const tip = tooltipOf(chip())!
    expect(tip).toContain('Last 7 days 3.42× · Previous 7 days 2.81×')
    expect(tip).toContain('Agents 136h 48m · Human baseline 40h')
    expect(tip).toContain('+21.7% vs previous 7 days')
  })

  it('marks incomplete current coverage without claiming a percentage change', async () => {
    renderChip({ ...HOURS, partial: true })
    await pollUntil(() => expect(chip()).toHaveTextContent('3.42×*'))
    expect(tooltipOf(chip())).toContain('Some execution records are incomplete.')
    expect(tooltipOf(chip())).not.toContain('%')
  })

  it('marks an incomplete previous period separately', async () => {
    renderChip({ ...HOURS, previousPartial: true })
    await pollUntil(() => expect(tooltipOf(chip())).toContain('Last 7 days 3.42× · Previous 7 days 2.81×*'))
    expect(tooltipOf(chip())).not.toContain('%')
  })

  it('reads the hours every minute independently of settings and usage', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const bridge: FixtureBridge = renderChip(HOURS)
      const get = vi.fn(async () => HOURS)
      bridge.hours.get = get
      await pollUntil(() => expect(chip()).toHaveTextContent('3.42×'))
      act(() => bridge.setUsage({}))
      expect(get).not.toHaveBeenCalled()
      await act(() => bridge.settings.set('ui.layout', 'left'))
      expect(get).not.toHaveBeenCalled()
      await act(async () => vi.advanceTimersByTime(60_000))
      await pollUntil(() => expect(get).toHaveBeenCalledTimes(1))
    } finally {
      vi.useRealTimers()
    }
  })

  it('appears once in Usage even with no provider readings and both composers present', async () => {
    const settings = createFixtureBridge().settings
    renderChip(
      HOURS,
      <>
        <SessionComposer mode={{ kind: 'start', onStart: async () => {}, folders: async () => ['/w'], chooseFolder: async () => null, settings }} />
        <SessionComposer mode={REPLY} />
      </>,
    )
    const ratio = await screen.findByRole('group', { name: /Last 7 days/ })
    expect(screen.getByRole('group', { name: 'Usage' })).toContainElement(ratio)
    expect(ratio.querySelector('svg')).toBeInTheDocument()
  })

  it('shows fresh readings without disturbing a draft', async () => {
    const bridge = renderChip(HOURS, <SessionComposer mode={REPLY} />)
    await pollUntil(() => expect(chip()).toHaveTextContent('3.42×'))
    const box = screen.getByRole('combobox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'Fix the build' } })
    bridge.hours.get = async () => ({ ...HOURS, agentMs: 80 * HOUR })
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    await pollUntil(() => expect(chip()).toHaveTextContent('2.00×'))
    expect(box).toHaveValue('Fix the build')
  })
})
