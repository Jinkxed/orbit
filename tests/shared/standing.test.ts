import { describe, expect, it } from 'vitest'
import { parseCron, scheduleInWords } from '../../src/shared/standing'

describe('scheduleInWords', () => {
  it.each([
    ['30 6 * * 1-5', 'Weekdays 6:30'],
    ['0 9 * * *', 'Daily 9:00'],
    ['0 8 * * 5', 'Fridays 8:00'],
    ['0 8 * * FRI', 'Fridays 8:00'],
    ['5 18 * * 0,6', 'Weekends 18:05'],
    ['0 10 * * 6-7', 'Weekends 10:00'],
    ['0 7 * * 7', 'Sundays 7:00'],
    ['0 7 * * 1,3,5', 'Mon, Wed, Fri 7:00'],
    ['0 7 * * MON-FRI', 'Weekdays 7:00'],
    ['0 7 * * 0-6', 'Daily 7:00'],
    ['*/15 * * * *', 'Every 15 minutes'],
    ['*/1 * * * *', 'Every minute'],
    ['0 * * * *', 'Hourly'],
    ['0 */4 * * *', 'Every 4 hours'],
  ])('reads the cron %s as %s', (expr, words) => {
    expect(scheduleInWords(expr)).toBe(words)
  })

  it.each([
    ['FREQ=DAILY;BYHOUR=9;BYMINUTE=0', 'Daily 9:00'],
    ['RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=6;BYMINUTE=30', 'Weekdays 6:30'],
    ['FREQ=WEEKLY;BYDAY=FR;BYHOUR=8', 'Fridays 8:00'],
    ['FREQ=WEEKLY;BYDAY=SA,SU;BYHOUR=10;BYMINUTE=15', 'Weekends 10:15'],
    ['FREQ=MINUTELY;INTERVAL=15', 'Every 15 minutes'],
    ['FREQ=HOURLY', 'Hourly'],
    ['FREQ=HOURLY;INTERVAL=2', 'Every 2 hours'],
    ['FREQ=DAILY', 'Daily'],
    // An hourly rule on one set minute, said in full (the Codex app's default automation rule).
    ['FREQ=HOURLY;INTERVAL=24;BYMINUTE=0', 'Every 24 hours at :00'],
    ['FREQ=HOURLY;BYMINUTE=5', 'Hourly at :05'],
    ['DTSTART:20261204T090000Z\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0', 'Daily 9:00'],
  ])('reads the RRULE %s as %s', (expr, words) => {
    expect(scheduleInWords(expr)).toBe(words)
  })

  it.each([
    '*/45 * * * *',
    '0 */5 * * *',
    '0 9 1 * *',
    '0 9 * 6 *',
    '0 9,17 * * *',
    '15,45 * * * *',
    '0 9 * * 1-3-5',
    '0 25 * * *',
    '0 9 * * *  extra',
    '@daily',
    'FREQ=MONTHLY;BYMONTHDAY=1',
    'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO',
    'FREQ=DAILY;COUNT=3',
    // Minutely and hourly rules restricted by any other BY* part: shortened, they would say they fire more than they do.
    'FREQ=MINUTELY;INTERVAL=15;BYHOUR=9',
    'FREQ=MINUTELY;BYDAY=MO',
    'FREQ=HOURLY;BYDAY=MO,TU,WE,TH,FR',
    'FREQ=HOURLY;INTERVAL=2;BYHOUR=9,11,13',
    'FREQ=HOURLY;BYMINUTE=0,30',
    'FREQ=HOURLY;BYMINUTE=0;BYDAY=MO',
    'FREQ=WEEKLY;BYDAY=1MO',
    'every morning',
    '',
  ])('returns %j as written when it is not a shape it says in words', (expr) => {
    expect(scheduleInWords(expr)).toBe(expr)
  })
})

describe('parseCron', () => {
  const days = (expr: string) => [...(parseCron(expr)?.weekdays ?? [])].sort((a, b) => a - b)

  it('reads day names in any case, and 7 as Sunday, alone or ending a range', () => {
    expect(days('0 9 * * MON-FRI')).toEqual([1, 2, 3, 4, 5])
    expect(days('0 9 * * sat,Sun')).toEqual([0, 6])
    expect(days('0 9 * * 7')).toEqual([0])
    expect(days('0 9 * * 5-7')).toEqual([0, 5, 6])
    expect(days('0 9 * * */2')).toEqual([0, 2, 4, 6])
  })

  it('reads each field, and whether a day matching either day field fires', () => {
    expect(parseCron('*/20 8-10 1,15 6 *')).toEqual({
      minutes: new Set([0, 20, 40]),
      hours: new Set([8, 9, 10]),
      days: new Set([1, 15]),
      months: new Set([6]),
      weekdays: new Set([0, 1, 2, 3, 4, 5, 6]),
      dayOrWeekday: false,
    })
    expect(parseCron('0 9 15 * MON')?.dayOrWeekday).toBe(true)
  })

  it.each(['@daily', '0 9 * *', '0 0 9 * * *', '60 * * * *', '0 9 * * 5-1', '*/0 * * * *', '0 9 ? * *', '0,,5 * * * *', '0 9 * JAN *', '0 9 * * FUNDAY', ''])(
    'is null for %j',
    (expr) => {
      expect(parseCron(expr)).toBeNull()
    },
  )
})
