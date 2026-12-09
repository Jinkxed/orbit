import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseAgyUsage, parseClaudeUsage, parseCodexRateLimits, pickHeadline } from '../../../src/main/usage/parse'
import { severityOf, weeklyResetsAt, type ProviderUsage, type UsageWindow } from '../../../src/shared/usage'
import type { GetAccountRateLimitsResponse } from '../../../src/main/providers/codex/protocol/v2/GetAccountRateLimitsResponse'
import type { RateLimitSnapshot } from '../../../src/main/providers/codex/protocol/v2/RateLimitSnapshot'

const fixture = (name: string): string => readFileSync(join(__dirname, '../../fixtures/usage', name), 'utf8')

/** A Claude stream with one assistant line carrying this `usage_report`, then the result line. */
const claudeStream = (usageReport: unknown): string =>
  [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    JSON.stringify({ type: 'assistant', message: { content: [] }, usage_report: usageReport }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false }),
  ].join('\n')

const limitRow = (kind: string, percent: number, scope: unknown = null) => ({
  kind,
  group: kind === 'session' ? 'session' : 'weekly',
  percent,
  resets_at: '2026-12-08T16:00:00.000Z',
  scope,
  severity: 'normal',
  is_active: false,
})

const codexSnapshot = (primary: RateLimitSnapshot['primary'], secondary: RateLimitSnapshot['secondary']): RateLimitSnapshot => ({
  limitId: 'codex',
  limitName: null,
  normalModelSlug: null,
  primary,
  secondary,
  credits: null,
  individualLimit: null,
  spendControlReached: null,
  planType: null,
  rateLimitReachedType: null,
})

const window = (kind: UsageWindow['kind'], percentUsed: number, label: string = kind): UsageWindow => ({ label, kind, percentUsed, resetsAt: null })

describe('parseClaudeUsage', () => {
  it('reads an account with no plan limits and only monthly credits as a monthly headline, not an error', () => {
    const usage = parseClaudeUsage(fixture('claude-credits.jsonl'))
    expect(usage.state).toBe('ok')
    expect(usage.reason).toBeUndefined()
    expect(usage.headline).toEqual({ label: 'Monthly credits', kind: 'monthly', percentUsed: 25, resetsAt: null })
    expect(usage.windows).toEqual([usage.headline])
  })

  it('maps session and weekly limit rows, headlining the overall weekly window', () => {
    const usage = parseClaudeUsage(fixture('claude-limits.jsonl'))
    expect(usage.state).toBe('ok')
    expect(usage.headline).toEqual({ label: 'Weekly', kind: 'weekly', percentUsed: 42, resetsAt: '2026-12-08T16:00:00.000Z' })
    expect(usage.windows).toEqual([
      { label: 'Session', kind: 'session', percentUsed: 12, resetsAt: '2026-12-03T22:00:00.000Z' },
      { label: 'Weekly', kind: 'weekly', percentUsed: 42, resetsAt: '2026-12-08T16:00:00.000Z' },
      { label: 'Opus weekly', kind: 'weekly', percentUsed: 55, resetsAt: '2026-12-08T16:00:00.000Z' },
    ])
  })

  it('labels a surface-scoped weekly row by its surface and keeps an unknown meter as other', () => {
    const usage = parseClaudeUsage(
      claudeStream({
        rate_limits: {
          limits: [limitRow('weekly_scoped', 20, { surface: { display_name: 'Claude Design' } }), limitRow('daily_tokens', 7)],
          extra_usage: null,
        },
      }),
    )
    expect(usage.windows.map((w) => [w.label, w.kind, w.percentUsed])).toEqual([
      ['Claude Design weekly', 'weekly', 20],
      ['daily_tokens', 'other', 7],
    ])
  })

  it('adds monthly credits beside plan limits, but the weekly window stays the headline', () => {
    const usage = parseClaudeUsage(
      claudeStream({
        rate_limits: {
          limits: [limitRow('weekly_all', 10)],
          extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 4500, utilization: 90, currency: 'USD' },
        },
      }),
    )
    expect(usage.windows.map((w) => w.kind)).toEqual(['weekly', 'monthly'])
    expect(usage.headline?.kind).toBe('weekly')
  })

  it('ignores monthly credits that are switched off or have no utilization', () => {
    for (const extra of [
      { is_enabled: false, monthly_limit: 5000, used_credits: 100, utilization: 2, currency: 'USD' },
      { is_enabled: true, monthly_limit: null, used_credits: null, utilization: null },
    ]) {
      const usage = parseClaudeUsage(claudeStream({ rate_limits: { limits: [limitRow('session', 5)], extra_usage: extra } }))
      expect(usage.windows.map((w) => w.kind)).toEqual(['session'])
      expect(usage.headline?.kind).toBe('session')
    }
  })

  it('reports unavailable when the sign-in has no plan limits at all', () => {
    for (const report of [{ rate_limits: null }, { rate_limits: { limits: [], extra_usage: null } }, { rate_limits: { limits: null } }]) {
      const usage = parseClaudeUsage(claudeStream(report))
      expect(usage).toEqual({ state: 'unavailable', reason: 'Claude reports no plan limits for this sign-in.', headline: null, windows: [] })
    }
  })

  it('reads the last usage report when the stream carries several, skipping lines that are not JSON', () => {
    const stream = [
      'warning: something on stdout',
      JSON.stringify({ type: 'assistant', usage_report: { rate_limits: { limits: [limitRow('weekly_all', 1)] } } }),
      JSON.stringify({ type: 'assistant', message: { content: [] } }),
      JSON.stringify({ type: 'assistant', usage_report: { rate_limits: { limits: [limitRow('weekly_all', 2)] } } }),
    ].join('\n')
    expect(parseClaudeUsage(stream).headline?.percentUsed).toBe(2)
  })

  it('reports an error, never unavailable, when it lists limits none of which carries a percent', () => {
    expect(parseClaudeUsage(claudeStream({ rate_limits: { limits: [{ kind: 'weekly_all', percent: null }, { kind: 'session' }] } }))).toEqual({
      state: 'error',
      reason: 'Claude sent usage limits Orbit could not read.',
      headline: null,
      windows: [],
    })
  })

  it('reports an error when no usage report comes back', () => {
    for (const stdout of ['', 'not json at all', JSON.stringify({ type: 'result', subtype: 'success' })]) {
      const usage = parseClaudeUsage(stdout)
      expect(usage).toEqual({ state: 'error', reason: 'Claude did not return a usage report.', headline: null, windows: [] })
    }
  })
})

describe('parseCodexRateLimits', () => {
  it('maps the five-hour primary to session and the seven-day secondary to weekly, headlining weekly', () => {
    const usage = parseCodexRateLimits((JSON.parse(fixture('codex.json')) as GetAccountRateLimitsResponse).rateLimits)
    expect(usage.state).toBe('ok')
    expect(usage.windows).toEqual([
      { label: 'Session', kind: 'session', percentUsed: 18, resetsAt: '2026-12-03T22:00:00.000Z' },
      { label: 'Weekly', kind: 'weekly', percentUsed: 64, resetsAt: '2026-12-08T16:00:00.000Z' },
    ])
    expect(usage.headline).toEqual(usage.windows[1])
  })

  it('reads a snapshot with only a secondary window', () => {
    const usage = parseCodexRateLimits(codexSnapshot(null, { usedPercent: 30, windowDurationMins: 10080, resetsAt: null }))
    expect(usage.windows).toEqual([{ label: 'Weekly', kind: 'weekly', percentUsed: 30, resetsAt: null }])
    expect(usage.headline?.percentUsed).toBe(30)
  })

  it('keeps a window of another length as other and headlines the secondary when there is no weekly window', () => {
    const usage = parseCodexRateLimits(
      codexSnapshot({ usedPercent: 5, windowDurationMins: 60, resetsAt: null }, { usedPercent: 40, windowDurationMins: 1440, resetsAt: null }),
    )
    expect(usage.windows.map((w) => [w.label, w.kind])).toEqual([
      ['1h window', 'other'],
      ['24h window', 'other'],
    ])
    expect(usage.headline?.percentUsed).toBe(40)
  })

  it('headlines the secondary over a five-hour primary when neither is weekly', () => {
    const usage = parseCodexRateLimits(
      codexSnapshot({ usedPercent: 5, windowDurationMins: 300, resetsAt: null }, { usedPercent: 40, windowDurationMins: 1440, resetsAt: null }),
    )
    expect(usage.windows.map((w) => w.kind)).toEqual(['session', 'other'])
    expect(usage.headline).toEqual({ label: '24h window', kind: 'other', percentUsed: 40, resetsAt: null })
  })

  it('headlines a weekly primary over a secondary of another length', () => {
    const usage = parseCodexRateLimits(
      codexSnapshot({ usedPercent: 33, windowDurationMins: 10080, resetsAt: null }, { usedPercent: 40, windowDurationMins: 1440, resetsAt: null }),
    )
    expect(usage.headline?.percentUsed).toBe(33)
  })

  it('reports unavailable when Codex sends no windows', () => {
    expect(parseCodexRateLimits(codexSnapshot(null, null))).toEqual({
      state: 'unavailable',
      reason: 'Codex reports no rate limits for this sign-in.',
      headline: null,
      windows: [],
    })
  })
})

describe('parseAgyUsage', () => {
  it('converts remaining fraction to percent used on the weekly bucket', () => {
    const usage = parseAgyUsage(fixture('agy.json'))
    expect(usage.state).toBe('ok')
    expect(usage.headline).toEqual({ label: 'Gemini Models weekly', kind: 'weekly', percentUsed: 40, resetsAt: '2026-12-09T16:00:00Z' })
    expect(usage.windows).toEqual([usage.headline])
  })

  it('reads every group and keeps a non-weekly bucket as other', () => {
    const stdout = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            { name: 'Pro', buckets: [{ window: 'daily', name: 'Daily', remaining_fraction: 0.5, reset_time: null }] },
            { name: 'Flash', buckets: [{ window: 'weekly', name: 'Weekly', remaining_fraction: 1, reset_time: '2026-12-09T00:00:00Z' }] },
          ],
        },
      },
    })
    const usage = parseAgyUsage(stdout)
    expect(usage.windows).toEqual([
      { label: 'Pro daily', kind: 'other', percentUsed: 50, resetsAt: null },
      { label: 'Flash weekly', kind: 'weekly', percentUsed: 0, resetsAt: '2026-12-09T00:00:00Z' },
    ])
    expect(usage.headline?.label).toBe('Flash weekly')
  })

  it('reports unavailable when the sign-in has no usage buckets', () => {
    const usage = parseAgyUsage(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } }))
    expect(usage).toEqual({ state: 'unavailable', reason: 'Gemini reports no usage limits for this sign-in.', headline: null, windows: [] })
  })

  it('reports an error for output it cannot read or a failed command', () => {
    for (const stdout of ['', '<html>oops</html>', '{"status":"SUCCESS"', '[]']) {
      expect(parseAgyUsage(stdout)).toEqual({
        state: 'error',
        reason: 'Gemini returned a usage report Orbit could not read.',
        headline: null,
        windows: [],
      })
    }
    expect(parseAgyUsage(JSON.stringify({ status: 'ERROR', response: 'Not signed in.\nRun agy login.' }))).toEqual({
      state: 'error',
      reason: 'Not signed in.',
      headline: null,
      windows: [],
    })
    expect(parseAgyUsage(JSON.stringify({ status: 'ERROR', response: '' })).reason).toBe('Gemini could not report usage.')
  })

  it('reports an error, never unavailable, when it lists buckets none of which carries a remaining fraction', () => {
    const stdout = JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ window: 'weekly' }] }] } } })
    expect(parseAgyUsage(stdout)).toMatchObject({ state: 'error', reason: 'Gemini returned a usage report Orbit could not read.' })
  })
})

describe('pickHeadline', () => {
  it('prefers the first weekly window, then monthly, then any other window, and the session only when nothing else is left', () => {
    expect(pickHeadline([window('session', 90), window('weekly', 42, 'Weekly'), window('weekly', 55, 'Opus weekly')])?.label).toBe('Weekly')
    expect(pickHeadline([window('session', 90), window('monthly', 30)])?.kind).toBe('monthly')
    expect(pickHeadline([window('session', 10), window('other', 90, 'Daily')])?.label).toBe('Daily')
    expect(pickHeadline([window('other', 50, 'Daily')])?.label).toBe('Daily')
    expect(pickHeadline([window('session', 10)])?.kind).toBe('session')
  })

  it('returns null with no windows', () => {
    expect(pickHeadline([])).toBeNull()
  })
})

describe('severityOf', () => {
  it('turns warning at 75% used and critical at 90%', () => {
    expect(severityOf(0)).toBe('normal')
    expect(severityOf(74)).toBe('normal')
    expect(severityOf(74.9)).toBe('normal')
    expect(severityOf(75)).toBe('warning')
    expect(severityOf(89.9)).toBe('warning')
    expect(severityOf(90)).toBe('critical')
    expect(severityOf(100)).toBe('critical')
  })
})

describe('weeklyResetsAt', () => {
  const usage = (headline: UsageWindow | null, windows: UsageWindow[]): ProviderUsage => ({
    provider: 'claude',
    state: 'ok',
    headline,
    windows,
    checkedAt: '2026-12-03T17:00:00.000Z',
  })

  it('returns the weekly window reset in epoch ms', () => {
    const weekly = { ...window('weekly', 42), resetsAt: '2026-12-08T16:00:00.000Z' }
    expect(weeklyResetsAt(usage(weekly, [window('session', 1), weekly]))).toBe(Date.parse('2026-12-08T16:00:00.000Z'))
  })

  it('finds a weekly window that is not the headline', () => {
    const weekly = { ...window('weekly', 42), resetsAt: '2026-12-08T16:00:00.000Z' }
    const monthly = window('monthly', 80)
    expect(weeklyResetsAt(usage(monthly, [monthly, weekly]))).toBe(Date.parse('2026-12-08T16:00:00.000Z'))
  })

  it('is null without usage, a weekly window, or a reset time', () => {
    expect(weeklyResetsAt(undefined)).toBeNull()
    expect(weeklyResetsAt(usage(window('monthly', 30), [window('monthly', 30)]))).toBeNull()
    expect(weeklyResetsAt(usage(window('weekly', 30), [window('weekly', 30)]))).toBeNull()
  })
})
