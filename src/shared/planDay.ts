import { addDays } from './dates'
import { canSaveSchedule, configuredSchedule, parseSchedule, defaultSchedule, isTime, localMinute, uniqueInstant, type WorkSchedule } from './schedule'

export interface DayCalendar {
  id: string
  title: string
  visibility: 'included' | 'private'
}

interface MeetingBrief {
  purpose?: string
  prior?: string
  changes?: string
  question?: string
}

interface DayOccurrence {
  calendarId: string
  eventId: string
  uid?: string
  originalStart?: string
  start: number
  end: number
  allDay: boolean
  busy: boolean
  cancelled: boolean
  observedAt?: number
  private: boolean
  title?: string
  brief?: MeetingBrief
}

interface Claim {
  action: string
  owner?: string
  side: 'mine' | 'other' | 'unknown'
  kind: 'commitment' | 'suggestion' | 'uncertain'
  due?: string
  quote: string
  locator?: string
}

interface MeetingEvidence {
  calendarId: string
  eventId: string
  originalStart?: string
  source: string
  reference: string
  summary?: string
  claims: Claim[]
}

export interface DaySnapshot {
  account: { provider: string; id: string; label: string }
  day: string
  zone: string
  /** Explicit Google Calendar hours for this day in this zone. An empty list means the day is off. */
  workingHours?: DayWorkingHours[]
  capturedAt: number
  coverage: 'complete' | 'partial'
  calendars: DayCalendar[]
  occurrences: DayOccurrence[]
  evidence: MeetingEvidence[]
  unresolved: number
}

export interface DayMeeting {
  id: string
  aliases?: string[]
  title: string
  start: number
  end: number
  busy: boolean
  allDay: boolean
  kind: 'meeting' | 'protected' | 'adhoc'
  recurring?: boolean
  calendars?: string[]
  brief?: MeetingBrief
  evidence: MeetingEvidence[]
}

export interface DayAccount {
  key: string
  label: string
  offline: boolean
  snapshots: DaySnapshot[]
  excluded: string[]
  identities: [string, string][]
}

type Input = Record<string, unknown>
const record = (value: unknown): Input => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object.')
  return value as Input
}
const list = (value: unknown, limit: number): unknown[] => {
  if (!Array.isArray(value) || value.length > limit) throw new Error('A snapshot list is missing or too large.')
  return value
}
const word = (value: unknown, limit: number): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new Error('A required text field is missing or too long.')
  return value.trim()
}
const optional = (value: unknown, limit: number) => value == null ? undefined : word(value, limit)
const flag = (value: unknown): boolean => {
  if (typeof value !== 'boolean') throw new Error('Expected a true or false field.')
  return value
}
function choice<T extends string>(value: unknown, choices: readonly T[]): T {
  if (!choices.includes(value as T)) throw new Error('A field has an unsupported value.')
  return value as T
}
function dayValue(value: unknown): string {
  const day = word(value, 10)
  const parsed = Date.parse(day + 'T00:00:00Z')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== day)
    throw new Error('Use a valid calendar date.')
  return day
}
function instant(value: unknown): number {
  const iso = word(value, 40)
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(iso) || !Number.isFinite(Date.parse(iso)))
    throw new Error('Times need an explicit UTC offset.')
  dayValue(iso.slice(0, 10))
  return Date.parse(iso)
}
function originalStart(value: unknown): string | undefined {
  if (value == null) return undefined
  return typeof value === 'string' && value.length === 10 ? dayValue(value) : new Date(instant(value)).toISOString()
}
const sourceKey = (item: Pick<DayOccurrence, 'calendarId' | 'eventId' | 'originalStart'>) =>
  JSON.stringify([item.calendarId, item.eventId, item.originalStart ?? null])
const sharedKey = (item: DayOccurrence) => item.uid ? JSON.stringify([item.uid, item.originalStart ?? null]) : undefined
const aliasesFor = (item: DayOccurrence) => {
  const shared = sharedKey(item)
  return shared ? ['event:' + sourceKey(item), 'uid:' + shared] : ['event:' + sourceKey(item)]
}
const redirectPrefix = 'redirect:'

function canonicalId(identities: ReadonlyMap<string, string>, id: string): string {
  // Redirects always point toward a lexically smaller opaque ID.
  let next = identities.get(redirectPrefix + id)
  while (next !== undefined && next < id) {
    id = next
    next = identities.get(redirectPrefix + id)
  }
  return id
}

function occurrenceId(identities: ReadonlyMap<string, string>, event: DayOccurrence): string | undefined {
  const id = identities.get('event:' + sourceKey(event))
  return id === undefined ? undefined : canonicalId(identities, id)
}
export const dayAccountKey = (account: DaySnapshot['account']) => JSON.stringify([account.provider, account.id])

// Only these two provider spellings share an ID namespace. Keep saved keys intact.
export function sameCalendarAccount(a: string, b: string) {
  const key = (value: string) => value.replace(/^\["google",/, '["google calendar",')
  return key(a) === key(b)
}

/** The response is data. Only known, bounded fields are retained and all private event text is dropped. */
export function parseDaySnapshot(text: string, scope: 'calendar' | 'review' = 'review'): DaySnapshot {
  return parseDayResponse(text, scope).snapshot
}

export function parseDayResponse(text: string, scope: 'calendar' | 'review') {
  if (text.length > 450_000) throw new Error('The Plan snapshot is too large.')
  const fences = [...text.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)^\s*```[ \t]*$/gim)]
  const fence = fences.length === 1 ? fences[0] : undefined
  return { snapshot: readSnapshot(fence ? fence[1] : text, scope), dataOnly: !fence || text.trim() === fence[0].trim() }
}

function readSnapshot(text: string, scope: 'calendar' | 'review'): DaySnapshot {
  const raw = record(JSON.parse(text))
  if (raw.version !== 1) throw new Error('Use a version 1 Plan snapshot.')
  const account = record(raw.account)
  const provider = word(account.provider, 80).toLowerCase()
  const accountId = word(account.id, 320)
  const day = dayValue(raw.day)
  const zone = planTimeZone(word(raw.zone, 80))
  const workingHours = provider === 'google calendar' || provider === 'google' ? parseWorkingHours(raw.workingHours) : undefined
  const calendars = list(raw.calendars, 100).map((value): DayCalendar => {
    const calendar = record(value)
    const visibility = choice(calendar.visibility, ['included', 'private'] as const)
    return { id: word(calendar.id, 320), title: visibility === 'private' ? 'Private calendar' : word(calendar.title, 160), visibility }
  })
  const byCalendar = new Map(calendars.map(calendar => [calendar.id, calendar]))
  if (byCalendar.size !== calendars.length) throw new Error('Calendar IDs must be unique within the response.')
  const occurrences = list(raw.occurrences, 600).map((value): DayOccurrence => {
    const event = record(value)
    const calendarId = word(event.calendarId, 320)
    const calendar = byCalendar.get(calendarId)
    if (!calendar) throw new Error('Every event needs a calendar in this account.')
    const cancelled = flag(event.cancelled)
    const start = cancelled && event.start == null ? 0 : instant(event.start)
    const end = cancelled && event.end == null ? start : instant(event.end)
    if (!cancelled && end <= start) throw new Error('An event must end after it starts.')
    const isPrivate = (!cancelled && flag(event.private)) || calendar.visibility === 'private'
    const readDetails = !isPrivate && !cancelled
    const brief = readDetails && event.brief != null ? record(event.brief) : {}
    return {
      calendarId, eventId: word(event.eventId, 320), uid: optional(event.uid, 320), originalStart: originalStart(event.originalStart),
      start, end, allDay: !cancelled && flag(event.allDay), busy: !cancelled && flag(event.busy), cancelled, private: isPrivate,
      title: readDetails ? word(event.title, 240) : undefined,
      brief: readDetails ? {
        purpose: optional(brief.purpose, 1200), prior: optional(brief.prior, 1200),
        changes: optional(brief.changes, 1200), question: optional(brief.question, 1200),
      } : undefined,
    }
  })
  const byOccurrence = new Map<string, DayOccurrence[]>()
  for (const occurrence of occurrences) {
    const key = sourceKey(occurrence)
    const matches = byOccurrence.get(key) ?? []
    matches.push(occurrence)
    byOccurrence.set(key, matches)
  }
  let unresolved = 0
  const evidence = list(raw.evidence, scope === 'calendar' ? 0 : 150).flatMap((value): MeetingEvidence[] => {
    const item = record(value)
    const reference = {
      calendarId: word(item.calendarId, 320), eventId: word(item.eventId, 320), originalStart: originalStart(item.originalStart),
    }
    const matches = byOccurrence.get(sourceKey(reference))
    const match = choice(item.match, ['confirmed', 'uncertain'] as const)
    if (matches?.some(event => event.private)) return []
    const intervals = new Set(matches?.filter(event => !event.cancelled).map(event => `${event.start}:${event.end}`))
    if (match !== 'confirmed' || item.accountId !== accountId || intervals.size !== 1) {
      unresolved++
      return []
    }
    return [{
      ...reference, source: word(item.source, 80), reference: word(item.reference, 320),
      summary: optional(item.summary, 1800),
      claims: list(item.claims, 40).map(value => {
        const claim = record(value)
        return {
          action: word(claim.action, 300), owner: optional(claim.owner, 160),
          side: choice(claim.side, ['mine', 'other', 'unknown'] as const),
          kind: choice(claim.kind, ['commitment', 'suggestion', 'uncertain'] as const),
          due: claim.due == null ? undefined : dayValue(claim.due),
          quote: word(claim.quote, 1000), locator: optional(claim.locator, 160),
        }
      }),
    }]
  })
  return {
    account: { provider, id: accountId, label: word(account.label, 160) },
    day, zone, ...(workingHours && workingInstants(day, zone, workingHours) ? { workingHours } : {}),
    capturedAt: instant(raw.capturedAt), coverage: choice(raw.coverage, ['complete', 'partial'] as const),
    calendars, occurrences, evidence, unresolved,
  }
}

export const calendarCoverageInstructions = 'Coverage is complete when every intended calendar was read successfully for the full day, including every result page. Include moved or cancelled exceptions the source returns or that are otherwise known; do not mark coverage partial solely because the source does not establish whether it exposes unknown exceptions. Mark coverage partial when an intended calendar or result page could not be read, and never represent a failed read as an empty calendar.'

export function draftDaySnapshot(day: string, zone: string): string {
  return [
    `Read authorized calendar and related meeting context for ${day} in ${zone} for review in Orbit Plan.`,
    'Use only existing read permissions and one verified calendar account. If the account is ambiguous, ask me which account in this session first. If the source is inaccessible, explain why. Use meeting evidence only when its source is authorized for this same account. Do not write, send, grant permissions, change calendars, or disclose credentials, attendee lists, private notes, or unrelated details.',
    'Return one JSON block and no other content. Use these fields:',
    '{ "version": 1, "account": { "provider": "calendar service name", "id": "stable opaque connection/account ID", "label": "reviewable account label" }, "day": "YYYY-MM-DD", "zone": "IANA time zone", "capturedAt": "ISO timestamp with offset", "coverage": "complete or partial", "calendars": [], "occurrences": [], "evidence": [] }',
    'For Google Calendar use "Google Calendar" as account.provider. Include optional workingHours only from this account’s explicitly configured Google Calendar working hours settings. Express the hours for this day in the snapshot zone as a sorted array of non-overlapping objects with start and end in 24-hour HH:MM, each ending after it starts. Use [] only when the settings explicitly show this day is off. Never infer working hours from events, availability, or defaults. Omit workingHours if the settings are unavailable, disabled, ambiguous, or cannot be represented in the snapshot zone.',
    'For each calendar include id, title, and visibility ("included" or "private"). For private/excluded calendars use the title "Private calendar".',
    calendarCoverageInstructions,
    'For each occurrence include calendarId, eventId (provider ID), start and end (ISO timestamps with offsets, exclusive end for all-day events), allDay, busy, cancelled and private (booleans). Include uid (calendar-independent iCal UID) where available, and originalStart (original ISO timestamp or all-day date) for recurring instances, including moves and cancellations. Return overlapping events and known moved/cancelled exceptions. Omit titles and all details for private/excluded events. For other active events include title and optionally brief with purpose, prior, changes and question grounded in available evidence.',
    'For each evidence record include accountId (the same verified calendar account ID), calendarId, eventId and the same originalStart when recurring, match ("confirmed" only when the occurrence is verified, otherwise "uncertain"), source (for example Fathom or Granola), reference (a stable document ID or source link), optional summary, and claims. Omit all evidence for private/excluded events. Each claim needs action (use the same action wording for repeat mentions), owner only if identified, side ("mine", "other" or "unknown" relative to the verified calendar account), kind ("commitment", "suggestion" or "uncertain"), due only when explicitly stated (YYYY-MM-DD), a short exact quote, and optional locator such as a transcript timestamp. Keep unresolved matches and tentative suggestions distinct from commitments. Never infer owners or deadlines.',
  ].join('\n\n')
}

function scrubCalendar(snapshot: DaySnapshot, excluded: ReadonlySet<string>): DaySnapshot {
  const hiddenAliases = new Set(snapshot.occurrences.flatMap(event => event.private && !event.cancelled ? aliasesFor(event) : []))
  const occurrences = snapshot.occurrences.map(event =>
    excluded.has(event.calendarId) || aliasesFor(event).some(alias => hiddenAliases.has(alias))
      ? { ...event, title: undefined, brief: undefined }
      : event)
  const visible = new Set(occurrences.filter(event => event.title).map(sourceKey))
  return { ...snapshot, occurrences, evidence: snapshot.evidence.filter(item => visible.has(sourceKey(item))) }
}

/** Preview uses the same redaction as the confirmed cache. */
export function reviewDaySnapshot(snapshot: DaySnapshot, excluded: ReadonlySet<string>): DaySnapshot {
  return scrubCalendar(snapshot, excluded)
}

export function acceptDaySnapshot(
  previous: DayAccount | undefined, snapshot: DaySnapshot, excluded: ReadonlySet<string>, newId: () => string,
): DayAccount {
  const key = dayAccountKey(snapshot.account)
  if (previous && previous.key !== key) throw new Error('This snapshot is for a different account.')
  const index = new Map(previous?.identities)
  const sameDay = previous?.snapshots.find(item => item.day === snapshot.day && item.zone === snapshot.zone)
  if (sameDay && sameDay.capturedAt > snapshot.capturedAt) throw new Error('A newer snapshot is already saved for this day.')

  const existing = previous?.snapshots ?? []
  const clean = scrubCalendar(snapshot, excluded)
  // Join published IDs before allocating new ones. Redirects stay in the account identity index through revocation.
  const eventAliases = clean.occurrences.map(aliasesFor)
  for (const aliases of eventAliases) {
    const known = aliases.flatMap(alias => {
      const id = index.get(alias)
      return id === undefined ? [] : [canonicalId(index, id)]
    }).sort()
    const canonical = known[0]
    if (canonical === undefined) continue
    for (const id of known) if (id !== canonical) index.set(redirectPrefix + id, canonical)
    for (const alias of aliases) index.set(alias, canonical)
  }
  for (const aliases of eventAliases) {
    if (index.has(aliases[0])) continue
    const shared = aliases[1] === undefined ? undefined : index.get(aliases[1])
    const id = shared ?? newId()
    for (const alias of aliases) index.set(alias, id)
  }
  const cancelled = new Set(clean.occurrences.filter(event => event.cancelled).map(event => occurrenceId(index, event)))
  const keepCached = (event: DayOccurrence, capturedAt: number) =>
    event.cancelled || (event.observedAt ?? capturedAt) > clean.capturedAt || !cancelled.has(occurrenceId(index, event))
  // Only a fresh observation can keep a live mirror when the same read reports a cancellation.
  const fresher = new Set(clean.occurrences.map(sourceKey))
  const currentCalendars = new Set(clean.calendars.map(calendar => calendar.id))
  const additions = sameDay && clean.coverage === 'partial'
    ? sameDay.occurrences.filter(item => !fresher.has(sourceKey(item)) && keepCached(item, sameDay.capturedAt))
      .map(item => ({ ...item, observedAt: item.observedAt ?? sameDay.capturedAt }))
    : []
  const combined = scrubCalendar({
    ...clean,
    calendars: sameDay && clean.coverage === 'partial'
      ? [...clean.calendars, ...sameDay.calendars.filter(calendar => !currentCalendars.has(calendar.id))]
      : clean.calendars,
    occurrences: [...clean.occurrences, ...additions],
  }, excluded)
  if (sameDay) {
    const valid = new Set(combined.occurrences.filter(item => item.title).map(sourceKey))
    const current = new Set(combined.evidence.map(evidenceKey))
    combined.evidence = [
      ...combined.evidence,
      ...sameDay.evidence.filter(item => valid.has(sourceKey(item)) && !current.has(evidenceKey(item))),
    ]
  }
  const cached = existing.filter(item => item !== sameDay).map(item => cancelled.size
    ? { ...item, occurrences: item.occurrences.filter(event => keepCached(event, item.capturedAt)) }
    : item)
  const snapshots = [combined, ...cached]
    .sort((a, b) => b.capturedAt - a.capturedAt)
    .slice(0, 14)
  const latestCalendars = new Map<string, DayCalendar>()
  for (const saved of snapshots) {
    for (const calendar of saved.calendars) if (!latestCalendars.has(calendar.id)) latestCalendars.set(calendar.id, calendar)
  }
  const hidden = new Set(excluded)
  for (const calendar of latestCalendars.values()) if (calendar.visibility === 'private') hidden.add(calendar.id)
  return { key, label: snapshot.account.label, offline: false, snapshots: snapshots.map(item => scrubCalendar(item, hidden)), excluded: [...excluded], identities: [...index] }
}

export function excludeDayCalendars(account: DayAccount, excluded: ReadonlySet<string>): DayAccount {
  return { ...account, excluded: [...excluded], snapshots: account.snapshots.map(item => scrubCalendar(item, excluded)) }
}

const evidenceKey = (item: MeetingEvidence) => JSON.stringify([sourceKey(item), item.source, item.reference])

export function accountMeetings(account: DayAccount | undefined): DayMeeting[] {
  if (!account) return []
  const identities = new Map(account.identities)
  const byId = new Map<string, Map<string, { event: DayOccurrence; observedAt: number }>>()
  const lastCancellation = new Map<string, number>()
  const aliasesById = new Map<string, string[]>()
  for (const [key, id] of account.identities) {
    if (!key.startsWith(redirectPrefix)) continue
    const canonical = canonicalId(identities, id)
    const aliases = aliasesById.get(canonical) ?? []
    aliases.push(key.slice(redirectPrefix.length))
    aliasesById.set(canonical, aliases)
  }
  const labels = new Map<string, string>()
  const evidence = new Map<string, MeetingEvidence[]>()
  const evidenceKeys = new Set<string>()
  for (const snapshot of account.snapshots) {
    for (const calendar of snapshot.calendars) if (!labels.has(calendar.id)) labels.set(calendar.id, calendar.title)
    for (const event of snapshot.occurrences) {
      const id = occurrenceId(identities, event)
      if (id === undefined) continue
      const observedAt = event.observedAt ?? snapshot.capturedAt
      if (event.cancelled && observedAt > (lastCancellation.get(id) ?? -Infinity)) lastCancellation.set(id, observedAt)
      const copies = byId.get(id) ?? new Map<string, { event: DayOccurrence; observedAt: number }>()
      const key = sourceKey(event)
      const previous = copies.get(key)
      if (!previous || observedAt > previous.observedAt || (observedAt === previous.observedAt &&
        (event.cancelled || (!previous.event.cancelled && event.private)))) {
        copies.set(key, { event, observedAt })
      }
      byId.set(id, copies)
    }
    for (const item of snapshot.evidence) {
      const occurrence = sourceKey(item)
      const key = evidenceKey(item)
      if (evidenceKeys.has(key)) continue
      evidenceKeys.add(key)
      evidence.set(occurrence, [...(evidence.get(occurrence) ?? []), item])
    }
  }
  return [...byId].flatMap(([id, copies]): DayMeeting[] => {
    const cancelledAt = lastCancellation.get(id) ?? -Infinity
    const live = [...copies.values()].filter(copy => !copy.event.cancelled && copy.observedAt >= cancelledAt)
      .sort((a, b) => b.observedAt - a.observedAt).map(copy => copy.event)
    const mostRecent = live[0]
    if (!mostRecent) return []
    const protectedTime = live.some(item => item.private)
    const visible = protectedTime ? [] : live.filter(item => item.title)
    const busy = live.some(item => item.busy)
    if (!visible.length && !busy) return []
    const first = visible[0] ?? mostRecent
    const aliases = aliasesById.get(id)
    return [{
      id, ...(aliases?.length ? { aliases: aliases.sort() } : {}), title: first.title && !protectedTime ? first.title : 'Protected time', start: mostRecent.start, end: mostRecent.end,
      kind: visible.length ? 'meeting' : 'protected', busy, allDay: mostRecent.allDay,
      recurring: Boolean(first.originalStart), calendars: [...new Set(visible.flatMap(item => labels.get(item.calendarId) ?? []))],
      brief: visible.find(item => item.brief && Object.values(item.brief).some(Boolean))?.brief,
      evidence: visible.flatMap(item => evidence.get(sourceKey(item)) ?? []),
    }]
  })
}

export interface DayAction {
  action: string
  owner?: string
  side: Claim['side']
  kind: Claim['kind']
  due?: string
  citations: { source: string; reference: string; quote: string; locator?: string }[]
}

const normalized = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\s.!?]+$/u, '').replace(/\s+/gu, ' ')

export function dayActions(meeting: DayMeeting): DayAction[] {
  const groups = new Map<string, { claim: Claim; citation: DayAction['citations'][number] }[]>()
  for (const item of meeting.evidence) {
    for (const claim of item.claims) {
      const key = normalized(claim.action)
      const matches = groups.get(key) ?? []
      matches.push({ claim, citation: { source: item.source, reference: item.reference, quote: claim.quote, locator: claim.locator } })
      groups.set(key, matches)
    }
  }
  return [...groups.values()].map(items => {
    const explicit = items.filter(({ claim }) => claim.kind === 'commitment')
    const owners = new Map(explicit.flatMap(({ claim }) => claim.owner ? [[normalized(claim.owner), claim.owner] as const] : []))
    const sides = new Set(explicit.map(({ claim }) => claim.side).filter(side => side !== 'unknown'))
    const due = new Set(explicit.flatMap(({ claim }) => claim.due ?? []))
    const identified = explicit.some(({ claim }) => claim.owner && claim.side !== 'unknown')
    const kind = identified && owners.size === 1 && sides.size === 1
      ? 'commitment'
      : items.every(({ claim }) => claim.kind === 'suggestion') ? 'suggestion' : 'uncertain'
    return {
      action: items[0].claim.action, kind,
      owner: owners.size === 1 ? [...owners.values()][0] : undefined,
      side: kind === 'commitment' ? [...sides][0] : 'unknown',
      due: kind === 'commitment' && due.size === 1 ? [...due][0] : undefined,
      citations: [...new Map(items.map(({ citation }) => [JSON.stringify(citation), citation])).values()],
    }
  })
}

export type DayRailItem = {
  id: string
  kind: 'morning' | 'focus' | 'wrap' | 'meeting' | 'protected' | 'adhoc'
  title: string
  start: number
  end: number
  meeting?: DayMeeting
  breaks?: { start: number; end: number }[]
}

// Plan uses the daily bounds even when the Orbit schedule has no selected weekdays.
export function planSchedule(raw: string | null) {
  return configuredSchedule(raw) ?? (raw && canSaveSchedule(raw) ? parseSchedule(raw) : undefined)
}

export const planTimeZone = (timeZone?: string) => Intl.DateTimeFormat(undefined, { timeZone }).resolvedOptions().timeZone

export const planDayAt = (time: number, zone: string) => localMinute(time, zone).slice(0, 10)

/** Work blocks have no calendar record. URL-safe rail IDs let Linked work read them without allocating a registry row. */
export function planBlock(id: string, zone: string) {
  const focus = /^plan-focus-(-?\d{1,13})$/.exec(id)
  if (focus) {
    const start = Number(focus[1])
    return { day: planDayAt(start, zone), title: 'Focus', start }
  }
  const block = /^plan-(morning|wrap)-(\d{4}-\d{2}-\d{2})$/.exec(id)
  if (!block) return
  try {
    return { day: dayValue(block[2]), title: block[1] === 'morning' ? 'Morning work' : 'Wrap-up' }
  } catch { return }
}

function dayBoundary(day: string, zone: string, time: string): number {
  try {
    return uniqueInstant(day, time, zone)
  } catch {
    // Midnight can be skipped or repeated when a region changes its clocks.
    const guess = Date.parse(`${day}T${time}:00Z`)
    const target = `${day}T${time}`
    let before = guess - 36 * 60 * 60_000
    let after = guess + 36 * 60 * 60_000
    while (after - before > 60_000) {
      const middle = before + Math.round((after - before) / 120_000) * 60_000
      if (localMinute(middle, zone) >= target) after = middle
      else before = middle
    }
    return after
  }
}

export type DayWorkingHours = Pick<WorkSchedule, 'start' | 'end'>

const { start: defaultStart, end: defaultEnd } = defaultSchedule('UTC')
export const defaultDayWorkingHours: DayWorkingHours = { start: defaultStart, end: defaultEnd }

export function validDayWorkingHours(value: unknown): value is DayWorkingHours {
  if (!value || typeof value !== 'object') return false
  const { start, end } = value as Partial<DayWorkingHours>
  return isTime(start) && isTime(end) && start < end
}

function parseWorkingHours(value: unknown): DayWorkingHours[] | undefined {
  if (!Array.isArray(value) || value.length > 24) return undefined
  const hours: DayWorkingHours[] = []
  for (const interval of value) {
    if (!validDayWorkingHours(interval)) return undefined
    hours.push({ start: interval.start, end: interval.end })
  }
  hours.sort((a, b) => a.start.localeCompare(b.start))
  return hours.some((interval, index) => index > 0 && hours[index - 1].end > interval.start) ? undefined : hours
}

function workingInstants(day: string, zone: string, hours: readonly DayWorkingHours[]) {
  try {
    return hours.map(({ start, end }) => ({ start: uniqueInstant(day, start, zone), end: uniqueInstant(day, end, zone) }))
  } catch {
    return undefined
  }
}

export function dayRail(
  day: string, zone: string, meetings: readonly DayMeeting[], covered: boolean,
  hours: DayWorkingHours | readonly DayWorkingHours[] = defaultDayWorkingHours,
): DayRailItem[] {
  const dayStart = dayBoundary(day, zone, '00:00')
  const dayEnd = dayBoundary(addDays(day, 1), zone, '00:00')
  const bounds = meetings.filter(item => item.start < dayEnd && item.end > dayStart)
  const timed = bounds.map((meeting): DayRailItem => ({
    id: meeting.id, kind: meeting.kind, title: meeting.title,
    start: Math.max(dayStart, meeting.start), end: Math.min(dayEnd, meeting.end), meeting,
  })).sort((a, b) => a.start - b.start || a.end - b.end)

  const explicit = parseWorkingHours(hours)
  const fallback = validDayWorkingHours(hours) ? hours : defaultDayWorkingHours
  const windows = (explicit && workingInstants(day, zone, explicit)) ?? [
    { start: dayBoundary(day, zone, fallback.start), end: dayBoundary(day, zone, fallback.end) },
  ]
  if (!windows.length) return timed

  const busy = timed.filter(item => item.meeting?.busy)
  const items = [...timed]
  let nextBusy = 0
  let cursor = windows[0].start
  const addFocus = (until: number) => {
    if (covered && cursor < until) items.push({ id: `plan-focus-${cursor}`, kind: 'focus', title: 'Focus', start: cursor, end: until })
  }
  for (const [index, { start, end }] of windows.entries()) {
    cursor = Math.max(cursor, start)
    while (nextBusy < busy.length && busy[nextBusy].end <= start) nextBusy++
    if (index === 0) {
      const first = busy[nextBusy]
      cursor = first && first.start < end ? Math.max(start, first.start) : end
      const breaks = windows.slice(1).map((next, i) => ({ start: windows[i].end, end: next.start }))
      items.unshift({ id: `plan-morning-${day}`, kind: 'morning', title: 'Morning work', start, end: cursor, ...(breaks.length && { breaks }) })
    }
    while (nextBusy < busy.length && busy[nextBusy].start < end) {
      const item = busy[nextBusy++]
      addFocus(item.start)
      cursor = Math.max(cursor, item.end)
    }
    addFocus(end)
  }
  const wrap = Math.min(Math.max(cursor, windows[windows.length - 1].end), dayEnd)
  items.push({ id: `plan-wrap-${day}`, kind: 'wrap', title: 'Wrap-up', start: wrap, end: dayEnd })
  return items.sort((a, b) => a.start - b.start)
}

export function currentDayItem(items: readonly DayRailItem[], now: number): DayRailItem | undefined {
  const wrap = items.find(item => item.kind === 'wrap')
  const morning = items.find(item => item.kind === 'morning')
  // After a split, incomplete coverage cannot establish another focus interval.
  const pastFirstWindow = morning?.breaks && now >= morning.breaks[0].start
  return items.find(item => item.kind === 'meeting' && !item.meeting?.allDay && item.start <= now && now < item.end) ??
    items.find(item => (item.kind === 'protected' || item.kind === 'adhoc') && !item.meeting?.allDay && item.start <= now && now < item.end) ??
    items.find(item => !item.meeting && item.start <= now && now < item.end) ??
    (wrap && now < wrap.start ? (pastFirstWindow ? undefined : morning) : wrap)
}
