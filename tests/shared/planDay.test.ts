// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  acceptDaySnapshot, accountMeetings, currentDayItem, dayActions, dayRail,
  draftDaySnapshot, excludeDayCalendars, parseDaySnapshot, reviewDaySnapshot,
} from '../../src/shared/planDay'

const day = '2026-12-10'
const zone = 'America/New_York'
const at = (time: string) => `${day}T${time}:00-05:00`
const ms = (time: string) => Date.parse(at(time))
const calendars = [
  { id: 'team', title: 'Studio', visibility: 'included' },
  { id: 'mirror', title: 'Shared studio', visibility: 'included' },
  { id: 'private', title: 'Hidden calendar title', visibility: 'private' },
]
const meeting = (eventId: string, start: string, end: string, values: object = {}) => ({
  calendarId: 'team', eventId, title: eventId, start: at(start), end: at(end),
  allDay: false, busy: true, cancelled: false, private: false, ...values,
})
const response = (occurrences: unknown[], options: object = {}) => ({
  version: 1, account: { provider: 'calendar sample', id: 'account-a', label: 'Sample A' },
  day, zone, capturedAt: at('16:00'), coverage: 'complete', calendars, occurrences, evidence: [], ...options,
})
const read = (data: unknown) => parseDaySnapshot(JSON.stringify(data))
const ids = () => {
  let seq = 0
  return () => `opaque-${++seq}`
}

describe('reviewed Plan calendar snapshots', () => {
  it('keeps a moved recurring occurrence and its mirrored copy at one opaque identity', () => {
    const newId = ids()
    const shared = { uid: 'series-x', originalStart: at('10:00') }
    const first = acceptDaySnapshot(undefined, read(response([
      meeting('first', '10:00', '10:30', shared),
      meeting('copy', '10:00', '10:30', { ...shared, originalStart: day + 'T15:00:00Z', calendarId: 'mirror' }),
      meeting('same-title-next', '14:00', '14:30', { uid: 'series-x', originalStart: at('14:00'), title: 'first' }),
    ])), new Set(), newId)
    const old = accountMeetings(first)
    expect(old).toHaveLength(2)
    expect(old[0].calendars).toEqual(['Studio', 'Shared studio'])
    const second = acceptDaySnapshot(first, read(response([
      meeting('new-provider-id', '11:00', '11:45', shared),
      { calendarId: 'team', eventId: 'same-title-next', uid: 'series-x', originalStart: at('14:00'), cancelled: true },
    ], { capturedAt: at('17:00') })), new Set(), newId)
    expect(accountMeetings(second)).toMatchObject([{ id: old[0].id, start: ms('11:00'), end: ms('11:45') }])
    expect(accountMeetings(second)).toHaveLength(1)
  })

  it.each([false, true])('suppresses stale mirrors across cached days with explicit live copy = %s', keepLive => {
    const newId = ids()
    const recurring = { uid: 'shared-series', originalStart: at('10:00') }
    const earlierDay = '2026-12-09'
    const archive = { id: 'archive', title: 'Archive', visibility: 'included' }
    const earlier = acceptDaySnapshot(undefined, read(response([
      meeting('prior-mirror', '10:00', '10:30', { ...recurring, calendarId: archive.id }),
    ], { day: earlierDay, capturedAt: at('08:00'), calendars: [...calendars, archive] })), new Set(), newId)
    const copy = meeting('mirror-copy', '10:00', '10:30', { ...recurring, calendarId: 'mirror' })
    const first = acceptDaySnapshot(earlier, read(response([
      meeting('original', '10:00', '10:30', recurring), copy,
      meeting('next-instance', '14:00', '14:30', { ...recurring, originalStart: at('14:00') }),
    ])), new Set(), newId)
    const second = acceptDaySnapshot(first, read(response([
      { calendarId: 'team', eventId: 'original', ...recurring, cancelled: true },
      ...(keepLive ? [{ ...copy, title: 'Explicit live copy' }] : []),
    ], { coverage: 'partial' })), new Set(), newId)
    expect(accountMeetings(second).map(item => [item.title, item.calendars])).toEqual([
      ...(keepLive ? [['Explicit live copy', ['Shared studio']]] : []),
      ['next-instance', ['Studio']],
    ])
    expect(JSON.stringify(second.snapshots)).not.toContain('prior-mirror')
    if (!keepLive) expect(JSON.stringify(second.snapshots)).not.toContain('mirror-copy')
  })

  it('does not revive a mirror when an older response is imported after a cancellation', () => {
    const newId = ids()
    const recurring = { uid: 'shared-series', originalStart: at('10:00') }
    const cancelled = acceptDaySnapshot(undefined, read(response([
      { calendarId: 'team', eventId: 'original', ...recurring, cancelled: true },
    ], { capturedAt: at('17:00') })), new Set(), newId)
    const older = acceptDaySnapshot(cancelled, read(response([
      meeting('old-mirror', '10:00', '10:30', { ...recurring, calendarId: 'mirror' }),
    ], { day: '2026-12-09' })), new Set(), newId)
    expect(accountMeetings(older)).toEqual([])
  })

  it('merges previously separate IDs deterministically and preserves aliases through revocation', () => {
    const newId = ids()
    const originalStart = at('10:00')
    const separate = [
      meeting('original', '10:00', '10:30', { originalStart }),
      meeting('mirror-copy', '10:00', '10:30', { originalStart, calendarId: 'mirror' }),
      meeting('extra-copy', '10:00', '10:30', { originalStart, calendarId: 'mirror' }),
    ]
    const first = acceptDaySnapshot(undefined, read(response(separate)), new Set(), newId)
    const [original, mirror, extra] = accountMeetings(first)
    expect([original.aliases, mirror.aliases, extra.aliases]).toEqual([undefined, undefined, undefined])

    const matchingCopies = separate.slice(1).map(item => ({ ...item, uid: 'shared-series' }))
    const second = acceptDaySnapshot(first, read(response(matchingCopies)), new Set(), newId)
    const reversed = acceptDaySnapshot(first, read(response([...matchingCopies].reverse())), new Set(), newId)
    expect(accountMeetings(second)).toMatchObject([{ id: mirror.id, aliases: [extra.id] }])
    expect(accountMeetings(reversed)).toMatchObject([{ id: mirror.id, aliases: [extra.id] }])

    const merged = acceptDaySnapshot(second, read(response([
      { ...separate[0], uid: 'shared-series' }, ...matchingCopies,
    ], { capturedAt: at('17:00') })), new Set(), newId)
    expect(accountMeetings(merged)).toMatchObject([{ id: original.id, aliases: [mirror.id, extra.id] }])
    expect(new Map(merged.identities).get('redirect:' + extra.id)).toBe(mirror.id)
    const fresh = acceptDaySnapshot({ ...merged, snapshots: [] }, read(response([
      separate[2],
    ], { capturedAt: at('18:00') })), new Set(), newId)
    expect(accountMeetings(fresh)).toMatchObject([{ id: original.id, aliases: [mirror.id, extra.id] }])

    const other = acceptDaySnapshot(undefined, read(response([separate[2]], {
      account: { provider: 'calendar sample', id: 'account-b', label: 'Sample B' },
    })), new Set(), newId)
    expect(accountMeetings(other)[0].aliases).toBeUndefined()
  })

  it('redacts private titles, equivalent mirrored details and exclusions before review and persistence', () => {
    const hidden = meeting('hidden', '10:00', '10:30', { calendarId: 'private', uid: 'hidden-uid', title: 'Secret event' })
    const copy = meeting('mirrored', '10:00', '10:30', { calendarId: 'mirror', uid: 'hidden-uid', title: 'Secret mirror' })
    const excluded = meeting('excluded', '11:00', '11:30', { calendarId: 'mirror', title: 'Excluded event' })
    const raw = read(response([hidden, copy, excluded, meeting('visible', '13:00', '13:30')]))
    const preview = reviewDaySnapshot(raw, new Set(['mirror']))
    expect(JSON.stringify(preview)).not.toMatch(/Secret|Excluded event|Hidden calendar title/)
    const saved = acceptDaySnapshot(undefined, raw, new Set(), ids())
    const redacted = excludeDayCalendars(saved, new Set(['mirror']))
    expect(JSON.stringify(redacted)).not.toMatch(/Secret|Excluded event/)
    expect(accountMeetings(redacted).map(item => item.title)).toEqual(['Protected time', 'Protected time', 'visible'])
    expect(dayRail(day, zone, accountMeetings(redacted), true).filter(item => item.kind === 'focus').map(item => item.start))
      .toEqual([ms('10:30'), ms('11:30'), ms('13:30')])
  })

  it('retains omitted cached events on partial refresh and replaces them on a complete one', () => {
    const newId = ids()
    const initial = acceptDaySnapshot(undefined, read(response([meeting('event', '10:00', '10:30')])), new Set(), newId)
    const partial = acceptDaySnapshot(initial, read(response([], { capturedAt: at('17:00'), coverage: 'partial' })), new Set(), newId)
    expect(accountMeetings(partial)).toMatchObject([{ title: 'event' }])
    const refreshed = acceptDaySnapshot(partial, read(response([], { capturedAt: at('17:15') })), new Set(), newId)
    expect(accountMeetings(refreshed)).toEqual([])
    expect(() => acceptDaySnapshot(refreshed, read(response([])), new Set(), newId)).toThrow(/newer/)
    const other = read(response([], { account: { provider: 'calendar sample', id: 'account-b', label: 'Sample B' } }))
    expect(() => acceptDaySnapshot(refreshed, other, new Set(), newId)).toThrow(/different account/)
  })

  it('joins late evidence to the exact occurrence, keeps citations and leaves ambiguous promises unresolved', () => {
    const old = meeting('call', '10:00', '10:30', { originalStart: at('10:00') })
    const differentDate = meeting('call', '11:00', '11:30', { originalStart: at('11:00') })
    const claim = { action: 'Send the sample', owner: 'Riley', kind: 'commitment', side: 'mine', quote: 'I will send the sample.' }
    const note = { source: 'Transcript A', reference: 'note-a', accountId: 'account-a', calendarId: 'team', eventId: 'call',
      originalStart: at('10:00'), match: 'confirmed', claims: [claim, { ...claim, action: 'Try a redesign', kind: 'suggestion' }] }
    const newId = ids()
    const first = acceptDaySnapshot(undefined, read(response([old, differentDate], { evidence: [note] })), new Set(), newId)
    const same = { ...claim, action: 'send the sample.', due: '2026-12-12', quote: 'I can send it by December 12.' }
    const late = { ...note, source: 'Transcript B', reference: 'note-b', claims: [
      same, { ...claim, action: 'Review budget', owner: undefined, side: 'unknown' },
      { ...claim, action: 'Check the draft', owner: 'Alex', side: 'other' },
    ] }
    const later = read(response([old, differentDate], { capturedAt: at('17:00'), evidence: [
      late, { ...late, reference: 'wrong-account', accountId: 'account-b' }, { ...late, reference: 'uncertain', match: 'uncertain' },
    ] }))
    const updated = acceptDaySnapshot(first, later, new Set(), newId)
    expect(later.unresolved).toBe(2)
    expect(JSON.stringify(updated)).not.toMatch(/wrong-account/)
    const [call, unrelated] = accountMeetings(updated)
    expect(unrelated.evidence).toEqual([])
    expect(dayActions(call)).toMatchObject([
      { kind: 'commitment', side: 'mine', due: '2026-12-12', citations: [{ reference: 'note-b' }, { reference: 'note-a' }] },
      { kind: 'uncertain', side: 'unknown' }, { kind: 'commitment', side: 'other' }, { kind: 'suggestion', side: 'unknown' },
    ])
  })

  it('moves one occurrence between cached calendar days and drops it on a later cancellation', () => {
    const newId = ids()
    const recurring = { uid: 'series', originalStart: at('10:00') }
    const occurrence = meeting('call', '10:00', '11:00', recurring)
    const first = acceptDaySnapshot(undefined, read(response([occurrence])), new Set(), newId)
    const nextDay = '2026-12-11'
    const movedTo = nextDay + 'T14:00:00Z'
    const moved = { ...occurrence, start: movedTo, end: nextDay + 'T15:00:00Z' }
    const second = acceptDaySnapshot(first, read(response([moved], { day: nextDay, capturedAt: nextDay + 'T01:00:00Z' })), new Set(), newId)
    expect(accountMeetings(second)).toMatchObject([{ id: accountMeetings(first)[0].id, start: Date.parse(movedTo) }])
    const cancelled = { calendarId: 'team', eventId: 'call', ...recurring, cancelled: true }
    const final = acceptDaySnapshot(second,
      read(response([cancelled], { day: nextDay, capturedAt: nextDay + 'T02:00:00Z' })), new Set(), newId)
    expect(accountMeetings(final)).toEqual([])
  })

  it('requires zoned instants and accepts a single fenced provider reply', () => {
    expect(parseDaySnapshot('Draft below\n```json\n' + JSON.stringify(response([])) + '\n```\n').zone).toBe(zone)
    expect(() => read(response([meeting('call', '10:00', '11:00', { start: day + 'T10:00:00' })]))).toThrow(/offset/)
    expect(draftDaySnapshot(day, zone)).toContain('Do not write')
  })
})

describe('Plan day rail', () => {
  it('merges overlaps and consecutive calls, follows the clock, and hides gaps when coverage is unknown', () => {
    const snapshot = read(response([
      meeting('first', '10:00', '10:30'), meeting('overlap', '10:15', '10:45'),
      meeting('consecutive', '10:45', '11:00'), meeting('afternoon', '11:15', '12:00'),
    ]))
    const meetings = accountMeetings(acceptDaySnapshot(undefined, snapshot, new Set(), ids()))
    const rail = dayRail(day, zone, meetings, true)
    expect(rail.filter(item => item.kind === 'focus').map(item => [item.start, item.end]))
      .toEqual([[ms('11:00'), ms('11:15')], [ms('12:00'), ms('17:00')]])
    expect(['09:30', '10:45', '11:00', '17:00'].map(time => currentDayItem(rail, ms(time)).title))
      .toEqual(['Morning work', 'consecutive', 'Focus', 'Wrap-up'])
    const partial = dayRail(day, zone, meetings, false)
    expect(partial.some(item => item.kind === 'focus')).toBe(false)
    expect(currentDayItem(partial, ms('11:05')).title).toBe('Morning work')
  })

  it('places morning, Focus and wrap-up within personalized working hours', () => {
    const source = read(response([meeting('early', '07:00', '07:30'), meeting('midday', '10:00', '11:00')]))
    const meetings = accountMeetings(acceptDaySnapshot(undefined, source, new Set(), ids()))
    const rail = dayRail(day, zone, meetings, true, { start: '07:15', end: '14:30' })
    expect(rail.find(item => item.kind === 'morning')?.start).toBe(ms('07:15'))
    expect(rail.filter(item => item.kind === 'focus').map(item => [item.start, item.end]))
      .toEqual([[ms('07:30'), ms('10:00')], [ms('11:00'), ms('14:30')]])
    expect(rail.find(item => item.kind === 'wrap')?.start).toBe(ms('14:30'))
  })

  it('uses real local dates across a daylight-saving transition and reserves busy all-day time', () => {
    const date = '2026-03-08'
    const source = read(response([{
      ...meeting('all-day', '00:00', '23:00'),
      allDay: true, private: true, start: date + 'T00:00:00-05:00', end: '2026-03-09T00:00:00-04:00',
    }], { day: date }))
    const meetings = accountMeetings(acceptDaySnapshot(undefined, source, new Set(), ids()))
    const rail = dayRail(date, zone, meetings, true)
    expect(rail[0].title).toBe('Protected time')
    expect(rail[0].end - rail[0].start).toBe(23 * 60 * 60_000)
    expect(rail.some(item => item.kind === 'focus')).toBe(false)
    expect(rail.find(item => item.kind === 'morning')?.start).toBe(Date.parse('2026-03-08T13:00:00Z'))
  })
})
