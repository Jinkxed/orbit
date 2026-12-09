import { describe, expect, it } from 'vitest'
import { formatRatio, hoursSummary, windowLine, windowParts } from '../../src/renderer/usage/format'
import type { WeekHours } from '../../src/shared/schedule'
import type { UsageWindow } from '../../src/shared/usage'

const HOUR = 3_600_000
const NOW = Date.now()

/** Three days on at 4:00 PM, named by its weekday. */
const reset = new Date(NOW)
reset.setDate(reset.getDate() + 3)
reset.setHours(16, 0, 0, 0)
const WEEKDAY = reset.toLocaleDateString('en-US', { weekday: 'short' })

const window = (resetsAt: string | null): UsageWindow => ({ label: 'Weekly', kind: 'weekly', percentUsed: 64.4, resetsAt })

describe('usage format', () => {
  it('windowParts gives the label, the rounded percent used, and the reset', () => {
    expect(windowParts(window(reset.toISOString()), NOW)).toEqual({ label: 'Weekly', used: '64% used', reset: `resets ${WEEKDAY} 4:00 PM` })
  })

  it('windowParts has no reset when none is known or the one given does not parse', () => {
    expect(windowParts(window(null), NOW).reset).toBeNull()
    expect(windowParts(window('soon'), NOW).reset).toBeNull()
  })

  it('windowLine joins the parts, leaving out a missing reset', () => {
    expect(windowLine(window(reset.toISOString()), NOW)).toBe(`Weekly · 64% used · resets ${WEEKDAY} 4:00 PM`)
    expect(windowLine(window('soon'), NOW)).toBe('Weekly · 64% used')
  })

  it('formatRatio and hoursSummary say the week as the chip and Settings show it', () => {
    const week: WeekHours = { weekStart: NOW, agentMs: 61 * HOUR, humanMs: 24 * HOUR, ratio: 61 / 24, previousRatio: null }
    expect(formatRatio(week.ratio)).toBe('2.5x')
    expect(formatRatio(null)).toBe('n/a')
    expect(hoursSummary(week)).toBe('Agents 61h · You 24h')
    expect(hoursSummary({ ...week, agentMs: 0, humanMs: 30 * 60_000 })).toBe('Agents 0m · You 30m')
  })
})
