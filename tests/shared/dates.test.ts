import { afterEach, describe, expect, it } from 'vitest'
import { addDays, dueLabel, isDue, msFromIso, todayLocal } from '../../src/shared/dates'

const originalTz = process.env.TZ
afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ
  else process.env.TZ = originalTz
})

describe('todayLocal', () => {
  it('formats the local date as YYYY-MM-DD with padding', () => {
    process.env.TZ = 'UTC'
    expect(todayLocal(Date.UTC(2026, 0, 5, 12, 0))).toBe('2026-01-05')
  })

  it('uses the local day, not the UTC day, around local midnight', () => {
    process.env.TZ = 'America/Los_Angeles'
    // 07:30 UTC on Dec 1 is 23:30 on Nov 30 in Los Angeles (UTC-8).
    expect(todayLocal(Date.UTC(2026, 11, 1, 7, 30))).toBe('2026-11-30')
  })
})

describe('isDue', () => {
  it('is due on the day and overdue after, not before', () => {
    expect(isDue('2026-11-30', '2026-11-30')).toBe(true)
    expect(isDue('2026-11-29', '2026-11-30')).toBe(true)
    expect(isDue('2026-12-01', '2026-11-30')).toBe(false)
  })

  it('is never due without a due day', () => {
    expect(isDue(null, '2026-11-30')).toBe(false)
  })
})

describe('addDays', () => {
  it('moves by calendar days across months and years', () => {
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2026-12-01', -7)).toBe('2026-11-24')
  })
})

describe('dueLabel', () => {
  const today = '2026-11-30' // a Monday
  it('names the near days and the weekday within the week', () => {
    expect(dueLabel('2026-11-30', today)).toBe('Today')
    expect(dueLabel('2026-12-01', today)).toBe('Tomorrow')
    expect(dueLabel('2026-11-29', today)).toBe('Yesterday')
    expect(dueLabel('2026-12-03', today)).toBe('Thu')
  })

  it('gives the month and day further out, and the year when it differs', () => {
    expect(dueLabel('2026-12-14', today)).toBe('Dec 14')
    expect(dueLabel('2026-11-20', today)).toBe('Nov 20')
    expect(dueLabel('2027-01-08', today)).toBe('Jan 8, 2027')
  })
})

describe('msFromIso', () => {
  it('reads an ISO time as epoch ms, and anything else as null', () => {
    expect(msFromIso('2026-12-03T10:00:00.000Z')).toBe(Date.UTC(2026, 11, 3, 10))
    expect(msFromIso(null)).toBeNull()
    expect(msFromIso(undefined)).toBeNull()
    expect(msFromIso('')).toBeNull()
    expect(msFromIso('not a time')).toBeNull()
  })
})
