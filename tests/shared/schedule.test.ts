import { afterEach, describe, expect, it } from 'vitest'
import {
  SCHEDULE_KEY,
  defaultSchedule,
  formatHours,
  nextWorkdayStart,
  parseSchedule,
  previousWorkdayStart,
  scheduledMs,
  weekHours,
  weekStart,
  type WorkSchedule,
} from '../../src/shared/schedule'

const HOUR = 3_600_000
const at = (iso: string) => Date.parse(iso)

const originalTz = process.env.TZ
afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ
  else process.env.TZ = originalTz
})

const la: WorkSchedule = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00', timeZone: 'America/Los_Angeles' }
const tokyo: WorkSchedule = { ...la, timeZone: 'Asia/Tokyo' }

describe('defaultSchedule', () => {
  it('is Monday to Friday, 09:00 to 17:00, in the given timezone', () => {
    expect(defaultSchedule('America/Los_Angeles')).toEqual(la)
  })

  it('uses the system timezone when none is given', () => {
    expect(defaultSchedule().timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
  })

  it('is stored under the schedule setting key', () => {
    expect(SCHEDULE_KEY).toBe('schedule')
  })
})

describe('parseSchedule', () => {
  it('falls back to the default for a missing or unparseable value', () => {
    expect(parseSchedule(null, 'America/Los_Angeles')).toEqual(la)
    expect(parseSchedule('{bad', 'America/Los_Angeles')).toEqual(la)
    expect(parseSchedule('"text"', 'America/Los_Angeles')).toEqual(la)
    expect(parseSchedule('null', 'America/Los_Angeles')).toEqual(la)
  })

  it('reads a valid schedule as stored', () => {
    const stored = { days: [0, 6], start: '07:30', end: '12:15', timeZone: 'Asia/Tokyo' }
    expect(parseSchedule(JSON.stringify(stored), 'America/Los_Angeles')).toEqual(stored)
  })

  it('keeps the valid fields and defaults each invalid one', () => {
    const raw = JSON.stringify({ days: [2, 4], start: '9am', end: '16:00', timeZone: 'Mars/Olympus' })
    expect(parseSchedule(raw, 'Europe/London')).toEqual({
      days: [2, 4],
      start: '09:00',
      end: '16:00',
      timeZone: 'Europe/London',
    })
  })

  it('rejects days outside 0 to 6 and sorts and dedupes the rest', () => {
    expect(parseSchedule(JSON.stringify({ days: [5, 1, 1, 3] }), 'UTC').days).toEqual([1, 3, 5])
    expect(parseSchedule(JSON.stringify({ days: [1, 7] }), 'UTC').days).toEqual([1, 2, 3, 4, 5])
    expect(parseSchedule(JSON.stringify({ days: [1.5] }), 'UTC').days).toEqual([1, 2, 3, 4, 5])
  })

  it('keeps an empty work week, which means no scheduled hours', () => {
    expect(parseSchedule(JSON.stringify({ days: [] }), 'UTC').days).toEqual([])
  })

  it('defaults both times when the end is not after the start', () => {
    const s = parseSchedule(JSON.stringify({ start: '18:00', end: '08:00' }), 'UTC')
    expect([s.start, s.end]).toEqual(['09:00', '17:00'])
  })
})

describe('scheduledMs', () => {
  it('counts 40 hours for a full Monday to Friday week in Los Angeles', () => {
    // Monday 2026-11-30 00:00 PST to the next Monday 00:00 PST.
    expect(scheduledMs(la, at('2026-11-30T08:00:00Z'), at('2026-12-07T08:00:00Z'))).toBe(40 * HOUR)
  })

  it('counts only the part of a workday inside the range', () => {
    // Wednesday 2026-12-02, 12:00 to 15:00 PST.
    expect(scheduledMs(la, at('2026-12-02T20:00:00Z'), at('2026-12-02T23:00:00Z'))).toBe(3 * HOUR)
    // Wednesday 07:00 to 10:00 PST overlaps the workday by one hour.
    expect(scheduledMs(la, at('2026-12-02T15:00:00Z'), at('2026-12-02T18:00:00Z'))).toBe(1 * HOUR)
  })

  it('counts nothing for an empty or reversed range, or a weekend', () => {
    const t = at('2026-12-02T20:00:00Z')
    expect(scheduledMs(la, t, t)).toBe(0)
    expect(scheduledMs(la, t + HOUR, t)).toBe(0)
    // Saturday 2026-12-05 and Sunday 2026-12-06 in Los Angeles.
    expect(scheduledMs(la, at('2026-12-05T08:00:00Z'), at('2026-12-07T08:00:00Z'))).toBe(0)
  })

  it('counts nothing with no work days', () => {
    expect(scheduledMs({ ...la, days: [] }, at('2026-11-30T08:00:00Z'), at('2026-12-07T08:00:00Z'))).toBe(0)
  })

  it('still counts 8 hours per workday across the spring DST change', () => {
    // Friday 2026-03-06 00:00 PST to Wednesday 2026-03-11 00:00 PDT: Friday, Monday and Tuesday.
    expect(scheduledMs(la, at('2026-03-06T08:00:00Z'), at('2026-03-11T07:00:00Z'))).toBe(24 * HOUR)
  })

  it('places the workday at local 09:00 after the spring change, not at the old offset', () => {
    // Monday 2026-03-09 09:00 PDT is 16:00Z; under PST it would have been 17:00Z.
    expect(scheduledMs(la, at('2026-03-09T16:00:00Z'), at('2026-03-09T17:00:00Z'))).toBe(1 * HOUR)
    // 17:00 PDT is 00:00Z, so 00:00Z to 01:00Z is after work.
    expect(scheduledMs(la, at('2026-03-10T00:00:00Z'), at('2026-03-10T01:00:00Z'))).toBe(0)
  })

  it('still counts 8 hours per workday across the autumn DST change', () => {
    // Friday 2026-10-30 00:00 PDT to Tuesday 2026-11-03 00:00 PST: Friday and Monday.
    expect(scheduledMs(la, at('2026-10-30T07:00:00Z'), at('2026-11-03T08:00:00Z'))).toBe(16 * HOUR)
    // Monday 2026-11-02 09:00 PST is 17:00Z.
    expect(scheduledMs(la, at('2026-11-02T16:00:00Z'), at('2026-11-02T17:00:00Z'))).toBe(0)
  })

  it('counts elapsed time when the workday itself spans the change', () => {
    // Sunday 2026-03-08 00:00 to 12:00 in Los Angeles loses the 02:00 hour: 11 hours elapse.
    const sunday = { ...la, days: [0], start: '00:00', end: '12:00' }
    expect(scheduledMs(sunday, at('2026-03-08T08:00:00Z'), at('2026-03-08T19:00:00Z'))).toBe(11 * HOUR)
  })

  it('opens a window in the hours just after the change at the new offset', () => {
    // On Sunday 2026-03-08, 03:00 PDT is 10:00Z and 09:00 PDT is 16:00Z.
    const sunday = { ...la, days: [0], start: '03:00', end: '09:00' }
    expect(scheduledMs(sunday, at('2026-03-08T10:00:00Z'), at('2026-03-08T11:00:00Z'))).toBe(1 * HOUR)
    expect(scheduledMs(sunday, at('2026-03-08T16:00:00Z'), at('2026-03-08T17:00:00Z'))).toBe(0)
  })

  it('opens a window whose start falls in the spring-forward gap at the first instant after the gap', () => {
    // New York skips 02:00 to 03:00 on Sunday 2026-03-08: 02:30 never happens, so the day opens at 03:00 EDT (07:00Z),
    // not at 01:30 EST (06:30Z).
    const ny: WorkSchedule = { days: [0], start: '02:30', end: '05:00', timeZone: 'America/New_York' }
    expect(scheduledMs(ny, at('2026-03-08T06:30:00Z'), at('2026-03-08T07:00:00Z'))).toBe(0)
    expect(scheduledMs(ny, at('2026-03-08T06:00:00Z'), at('2026-03-08T10:00:00Z'))).toBe(2 * HOUR)
  })

  it('closes a window whose end falls in the spring-forward gap at the first instant after the gap', () => {
    // 01:00 EST (06:00Z) to the nonexistent 02:30, which resolves to 03:00 EDT (07:00Z): one hour.
    const ny: WorkSchedule = { days: [0], start: '01:00', end: '02:30', timeZone: 'America/New_York' }
    expect(scheduledMs(ny, at('2026-03-08T05:00:00Z'), at('2026-03-08T09:00:00Z'))).toBe(1 * HOUR)
  })

  it('counts Tokyo wall-clock hours when the system timezone is elsewhere', () => {
    process.env.TZ = 'America/New_York'
    // 2026-11-29T23:00Z is Sunday in UTC and New York but Monday 08:00 in Tokyo; 09:00Z is Monday 18:00 Tokyo.
    expect(scheduledMs(tokyo, at('2026-11-29T23:00:00Z'), at('2026-11-30T09:00:00Z'))).toBe(8 * HOUR)
    // Monday 09:00 to 12:00 Tokyo.
    expect(scheduledMs(tokyo, at('2026-11-30T00:00:00Z'), at('2026-11-30T03:00:00Z'))).toBe(3 * HOUR)
  })

  it('treats a Tokyo Saturday as a weekend even while it is still Friday in UTC', () => {
    process.env.TZ = 'America/New_York'
    // Saturday 2026-12-05 00:00 to Sunday 00:00 Tokyo is Friday 15:00Z to Saturday 15:00Z.
    expect(scheduledMs(tokyo, at('2026-12-04T15:00:00Z'), at('2026-12-05T15:00:00Z'))).toBe(0)
  })
})

describe('nextWorkdayStart', () => {
  // Thursday 2026-12-10 in Los Angeles; 09:00 PST is 17:00Z.
  it('is today\'s start on a work day before it', () => {
    expect(nextWorkdayStart(la, at('2026-12-10T16:00:00Z'))).toBe(at('2026-12-10T17:00:00Z'))
  })

  it('is the next work day\'s start from the start itself or after it', () => {
    expect(nextWorkdayStart(la, at('2026-12-10T17:00:00Z'))).toBe(at('2026-12-11T17:00:00Z'))
    expect(nextWorkdayStart(la, at('2026-12-10T18:00:00Z'))).toBe(at('2026-12-11T17:00:00Z'))
  })

  it('skips the weekend: from Friday after the start, Saturday or Sunday, it is Monday', () => {
    expect(nextWorkdayStart(la, at('2026-12-11T18:00:00Z'))).toBe(at('2026-12-14T17:00:00Z'))
    expect(nextWorkdayStart(la, at('2026-12-12T16:00:00Z'))).toBe(at('2026-12-14T17:00:00Z'))
    expect(nextWorkdayStart(la, at('2026-12-13T20:00:00Z'))).toBe(at('2026-12-14T17:00:00Z'))
  })

  it('is a week on when the only work day is today and its start has passed', () => {
    expect(nextWorkdayStart({ ...la, days: [4] }, at('2026-12-10T18:00:00Z'))).toBe(at('2026-12-17T17:00:00Z'))
  })

  it('is null with no work days', () => {
    expect(nextWorkdayStart({ ...la, days: [] }, at('2026-12-10T16:00:00Z'))).toBeNull()
  })

  it('reads the day and the start in the schedule\'s timezone, not the system\'s', () => {
    process.env.TZ = 'Asia/Kolkata'
    // The same instant is Thursday 08:00 in Los Angeles and Friday 01:00 in Tokyo; Friday is the only work day.
    const from = at('2026-12-10T16:00:00Z')
    expect(nextWorkdayStart({ ...la, days: [5] }, from)).toBe(at('2026-12-11T17:00:00Z'))
    expect(nextWorkdayStart({ ...tokyo, days: [5] }, from)).toBe(at('2026-12-11T00:00:00Z'))
    // Thursday 09:00 has not come in Los Angeles; in Tokyo it is already Friday, before its 09:00.
    expect(nextWorkdayStart(la, from)).toBe(at('2026-12-10T17:00:00Z'))
    expect(nextWorkdayStart(tokyo, from)).toBe(at('2026-12-11T00:00:00Z'))
  })

  it('places the start by local time across the DST changes', () => {
    // Friday 2026-03-06 18:00 PST to Monday 2026-03-09 09:00 PDT (16:00Z).
    expect(nextWorkdayStart(la, at('2026-03-07T02:00:00Z'))).toBe(at('2026-03-09T16:00:00Z'))
    // Friday 2026-10-30 18:00 PDT to Monday 2026-11-02 09:00 PST (17:00Z).
    expect(nextWorkdayStart(la, at('2026-10-31T01:00:00Z'))).toBe(at('2026-11-02T17:00:00Z'))
  })

  it('a start the clock skips (02:30 on the spring change) comes at the change, 03:00 PDT', () => {
    expect(nextWorkdayStart({ ...la, days: [0], start: '02:30' }, at('2026-03-07T20:00:00Z'))).toBe(at('2026-03-08T10:00:00Z'))
  })
})

describe('previousWorkdayStart', () => {
  // Every day at 01:00 in Chicago (CST, UTC-6 in December): 01:00 on Thursday 2026-12-10 is 07:00Z.
  const night: WorkSchedule = { days: [0, 1, 2, 3, 4, 5, 6], start: '01:00', end: '23:59', timeZone: 'America/Chicago' }

  it("is today's start once it has come, the start itself included", () => {
    expect(previousWorkdayStart(night, at('2026-12-10T09:00:00Z'))).toBe(at('2026-12-10T07:00:00Z'))
    expect(previousWorkdayStart(night, at('2026-12-10T07:00:00Z'))).toBe(at('2026-12-10T07:00:00Z'))
  })

  it("is the day before's start before today's has come", () => {
    // 00:30 local on Thursday.
    expect(previousWorkdayStart(night, at('2026-12-10T06:30:00Z'))).toBe(at('2026-12-09T07:00:00Z'))
  })

  it('skips days that are not work days, back as far as a week', () => {
    // Monday to Friday 09:00 in Los Angeles; from Sunday it is Friday's.
    expect(previousWorkdayStart(la, at('2026-12-13T20:00:00Z'))).toBe(at('2026-12-11T17:00:00Z'))
    // The only work day is today, before its start: last week's.
    expect(previousWorkdayStart({ ...la, days: [4] }, at('2026-12-10T16:00:00Z'))).toBe(at('2026-12-03T17:00:00Z'))
  })

  it('is null with no work days', () => {
    expect(previousWorkdayStart({ ...night, days: [] }, at('2026-12-10T09:00:00Z'))).toBeNull()
  })

  it('places the start by local time across the DST changes', () => {
    // Monday 2026-03-09 08:00 PDT (15:00Z) looks back to Friday 2026-03-06 09:00 PST (17:00Z).
    expect(previousWorkdayStart(la, at('2026-03-09T15:00:00Z'))).toBe(at('2026-03-06T17:00:00Z'))
  })
})

describe('weekStart', () => {
  it('steps back whole weeks from the weekly reset to the latest one not after now', () => {
    const resetsAt = at('2026-12-08T16:00:00Z')
    expect(weekStart(at('2026-12-03T17:00:00Z'), la, resetsAt)).toBe(at('2026-12-01T16:00:00Z'))
  })

  it('starts the week at the reset itself when the reset has just passed', () => {
    const resetsAt = at('2026-12-01T16:00:00Z')
    expect(weekStart(resetsAt, la, resetsAt)).toBe(resetsAt)
    expect(weekStart(at('2026-12-03T17:00:00Z'), la, resetsAt)).toBe(resetsAt)
  })

  it('steps forward from a stale reset time', () => {
    const resetsAt = at('2026-11-17T16:00:00Z')
    expect(weekStart(at('2026-12-03T17:00:00Z'), la, resetsAt)).toBe(at('2026-12-01T16:00:00Z'))
  })

  it('uses Monday 00:00 in the schedule timezone without a reset, not the system timezone', () => {
    process.env.TZ = 'Asia/Tokyo'
    // 2026-12-03T17:00Z is Thursday 09:00 in Los Angeles (and already Friday in Tokyo).
    expect(weekStart(at('2026-12-03T17:00:00Z'), la, null)).toBe(at('2026-11-30T08:00:00Z'))
  })

  it('treats Sunday as the end of the week and Monday midnight as its start', () => {
    // Sunday 2026-12-06 23:00 PST.
    expect(weekStart(at('2026-12-07T07:00:00Z'), la, null)).toBe(at('2026-11-30T08:00:00Z'))
    // Monday 2026-12-07 00:00 PST exactly.
    expect(weekStart(at('2026-12-07T08:00:00Z'), la, null)).toBe(at('2026-12-07T08:00:00Z'))
  })

  it('finds Monday midnight under the offset in force on Monday, across a DST change', () => {
    // Wednesday 2026-03-11 12:00 PDT; that week's Monday 00:00 is PDT (07:00Z).
    expect(weekStart(at('2026-03-11T19:00:00Z'), la, null)).toBe(at('2026-03-09T07:00:00Z'))
    // Wednesday 2026-11-04 12:00 PST; Monday 2026-11-02 00:00 is PST (08:00Z).
    expect(weekStart(at('2026-11-04T20:00:00Z'), la, null)).toBe(at('2026-11-02T08:00:00Z'))
  })
})

describe('weekHours', () => {
  const ws = at('2026-11-30T08:00:00Z')

  it('divides agent hours by human hours', () => {
    expect(weekHours(60 * HOUR, 24 * HOUR, ws)).toEqual({ weekStart: ws, agentMs: 60 * HOUR, humanMs: 24 * HOUR, ratio: 2.5, previousRatio: null })
  })

  it('has no ratio before any human hours have elapsed, and keeps the agent hours', () => {
    const week = weekHours(10 * HOUR, 0, ws)
    expect(week.ratio).toBeNull()
    expect(week.agentMs).toBe(10 * HOUR)
  })
})

describe('formatHours', () => {
  it('shows whole hours from an hour up', () => {
    expect(formatHours(61 * HOUR)).toBe('61h')
    expect(formatHours(HOUR)).toBe('1h')
    expect(formatHours(2.4 * HOUR)).toBe('2h')
  })

  it('shows minutes under an hour', () => {
    expect(formatHours(45 * 60_000)).toBe('45m')
    expect(formatHours(0)).toBe('0m')
  })

  it('never shows 60m: just under an hour rounds up to 1h', () => {
    expect(formatHours(59.8 * 60_000)).toBe('1h')
  })
})
