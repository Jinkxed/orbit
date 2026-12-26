import { orbitUrl } from './orbitLinks'
import { activityAt, familyOpens, liftWorking, rowTitle, sessionFamilies, waitingMember } from './outside'
import type { BoardColumn, Placement, SessionFamily } from './outside'
import { PROVIDER_TRAITS } from './providerTraits'
import { isProvider } from './types'
import type { BoardGroup, BoardLayout, OutsideRow, Provider } from './types'

export type BoardRowOrder = Pick<OutsideRow, 'kind' | 'id' | 'lastActivityAt'>

/** Match the board lists in SQLite, including their tie breaker. */
export function compareBoardRows(a: BoardRowOrder, b: BoardRowOrder): number {
  if (a.kind !== b.kind) return a.kind === 'outside' ? -1 : 1
  if (a.lastActivityAt !== b.lastActivityAt) return a.lastActivityAt > b.lastActivityAt ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** A provider session as one key: `provider:nativeRef`, the form runs.parent_ref stores. */
export const sessionRefKey = (provider: Provider, nativeRef: string): string => `${provider}:${nativeRef}`

/** Board card keys: what Chad's groups and pins are stored against (BoardLayout). */
export const groupCardKey = (groupId: string): string => `group:${groupId}`

/**
 * A session's card key: `provider:nativeRef` when its native ref is known (the same for an outside session and the
 * run it becomes), else `run:<id>` for a run Orbit started that has none yet.
 */
export const sessionCardKey = (provider: Provider, nativeRef: string | null, runId?: string): string => {
  if (nativeRef) return `${provider}:${nativeRef}`
  if (!runId) throw new Error('A session card key needs a native ref or a run id')
  return `run:${runId}`
}

/** What a card key names. */
export type CardKey =
  | { kind: 'group'; groupId: string }
  | { kind: 'session'; provider: Provider; nativeRef: string }
  | { kind: 'run'; runId: string }

/** The one place card keys are read: what the key names, or null when it is not a card key (one line, whole key). */
export function parseCardKey(key: string): CardKey | null {
  // No JS line terminator anywhere: \n, \r, U+2028 or U+2029.
  const [, prefix, rest] = /^([a-z]+):([^\n\r\u2028\u2029]+)$/.exec(key) ?? []
  if (!prefix || !rest) return null
  if (prefix === 'group') return { kind: 'group', groupId: rest }
  if (prefix === 'run') return { kind: 'run', runId: rest }
  return isProvider(prefix) ? { kind: 'session', provider: prefix, nativeRef: rest } : null
}

export function rowUrl(row: Pick<OutsideRow, 'cardKey'>): string | null {
  const key = parseCardKey(row.cardKey)
  return key?.kind === 'session' ? orbitUrl({ kind: 'session', provider: key.provider, ref: key.nativeRef }) : null
}

/** A key that can name a session card (groupable): `<provider>:…` or `run:…`. */
export const isSessionCardKey = (key: string): boolean => {
  const kind = parseCardKey(key)?.kind
  return kind === 'session' || kind === 'run'
}

/** A direct session pin shares the session's identity without taking on its board card or group. */
export const childPinKey = (cardKey: string): string => `child:${cardKey}`

export function childPinCardKey(key: string): string | null {
  if (!key.startsWith('child:')) return null
  const cardKey = key.slice('child:'.length)
  return isSessionCardKey(cardKey) ? cardKey : null
}

/** A session card, a group card, or a direct child pin. */
export const isPinnableKey = (key: string): boolean => parseCardKey(key) !== null || childPinCardKey(key) !== null

/** The most session cards a group holds. */
export const GROUP_KEYS_MAX = 100

/** The longest group label, in characters. */
export const GROUP_LABEL_MAX = 60

/** `text` cut to GROUP_LABEL_MAX characters (UTF-16 units, as checkGroupLabel counts), never ending in half a surrogate pair. */
export function fitGroupLabel(text: string): string {
  const cut = text.slice(0, GROUP_LABEL_MAX)
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut
}

/** A group label as stored: trimmed, 1 to GROUP_LABEL_MAX characters; anything else is refused. */
export function checkGroupLabel(v: unknown): string {
  const label = typeof v === 'string' ? v.trim() : ''
  if (!label || label.length > GROUP_LABEL_MAX) throw new Error('Invalid group label')
  return label
}

/** A board with no groups and nothing pinned. */
export const EMPTY_LAYOUT: BoardLayout = { groups: [], groupOf: {}, pinned: [] }

/** Whether a card key is a session of one conversation (the dot's): its card leads on its own, never in a group. */
const leadsAlone = (cardKey: string): boolean => {
  const key = parseCardKey(cardKey)
  return key?.kind === 'session' && PROVIDER_TRAITS[key.provider].oneConversation
}

/** The group a session card is in, when that group exists; null when it is in none (the dot's card is in none). */
export function groupIdOf(layout: BoardLayout, cardKey: string): string | null {
  const id = layout.groupOf[cardKey]
  return id !== undefined && !leadsAlone(cardKey) && layout.groups.some((g) => g.id === id) ? id : null
}

/** The key of the board card a session sits on: its group's card when it is in a group, else its own. */
export function boardCardKey(layout: BoardLayout, cardKey: string): string {
  const group = groupIdOf(layout, cardKey)
  return group === null ? cardKey : groupCardKey(group)
}

// A direct child pin survives its parent leaving the board or its own card joining a group.
export function sessionPinKey(layout: BoardLayout, row: OutsideRow, pins?: ReadonlySet<string>): string {
  const direct = childPinKey(row.cardKey)
  const pinned = (key: string) => pins ? pins.has(key) : layout.pinned.includes(key)
  if (pinned(direct)) return direct
  const card = boardCardKey(layout, row.cardKey)
  if (pinned(card)) return card
  return row.parentId || row.dotTask ? direct : card
}

/**
 * Which rows are pinned (sessionFamilies' pinned: on the board past PREVIOUS_MS of quiet, never in Previous work): a
 * session Chad pinned, or one in a group he pinned.
 */
export function pinnedOnBoard(layout: BoardLayout): (row: OutsideRow) => boolean {
  const pinned = new Set(layout.pinned)
  return (row) => pinned.has(row.cardKey) || pinned.has(childPinKey(row.cardKey)) || pinned.has(boardCardKey(layout, row.cardKey))
}

/**
 * One card on the board: where it sits, its key, its newest activity (epoch ms), whether Chad pinned it, and whether it
 * leads its column (the dot's card: Chad's own assistant comes before everything, pinned cards too).
 */
export type BoardCard = Placement & { key: string; at: number; pinned: boolean; lead?: true } & (
    | { kind: 'session'; family: SessionFamily }
    /** Its members on the board, newest first; waitingOn is the session (a member or a member's side session) that needs Chad. */
    | { kind: 'group'; group: BoardGroup; members: SessionFamily[]; waitingOn: OutsideRow | null }
  )

/** A card's band in its column: the leading card (the dot's), then pinned cards, then the rest. */
const band = (c: Pick<BoardCard, 'pinned' | 'lead'>): number => (c.lead ? 2 : 0) + Number(c.pinned)

/** A column's order: the leading card first, then pinned cards, then newest activity first within each band. */
export const byBandThenNewest = (a: Pick<BoardCard, 'pinned' | 'at' | 'lead'>, b: Pick<BoardCard, 'pinned' | 'at' | 'lead'>): number =>
  band(b) - band(a) || b.at - a.at

/** The columns from most to least pressing: a group sits in the first one any member sits in. */
const PRESSING: BoardColumn[] = ['needs_you', 'working', 'recent', 'previous']

/**
 * Where a group sits: lifted to its most pressing member's column; in background, with their jobs summed and named,
 * only when every working member is; unseen when a member in that
 * column is; done only when every member is. In Needs you, its reason is its `waiting` member's (the one it opens).
 */
function groupPlacement(members: SessionFamily[], waiting: SessionFamily | undefined): Placement {
  const column = PRESSING.find((c) => members.some((m) => m.placement.column === c))!
  const inColumn = members.filter((m) => m.placement.column === column)
  const reason = waiting?.placement.reason
  return {
    column,
    ...liftWorking(column === 'working' ? inColumn.map((m) => m.placement) : []),
    unseen: inColumn.some((m) => m.placement.unseen),
    done: members.every((m) => m.placement.done),
    ...(reason ? { reason } : {}),
  }
}

/**
 * The board's rows with one row per card key, for sessionFamilies. An outside session and the run it became
 * share a key until the next reload: the run's row stays, and a side session whose parent was the outside row names
 * the run's row instead, so it stays on that card.
 */
export function oneRowPerCard<T extends Pick<OutsideRow, 'id' | 'kind' | 'cardKey' | 'parentId'>>(rows: T[]): T[] {
  const kept = new Map<string, T>()
  for (const row of rows) {
    const seen = kept.get(row.cardKey)
    if (!seen || (seen.kind !== 'run' && row.kind === 'run')) kept.set(row.cardKey, row)
  }
  if (kept.size === rows.length) return rows
  const keptRows = new Set(kept.values())
  // A dropped row's id, to the id of the row kept under its key.
  const movedTo = new Map(rows.filter((r) => !keptRows.has(r)).map((r) => [r.id, kept.get(r.cardKey)!.id]))
  return rows.filter((r) => keptRows.has(r)).map((r) => (r.parentId && movedTo.has(r.parentId) ? { ...r, parentId: movedTo.get(r.parentId)! } : r))
}

function sessionBoardCard(family: SessionFamily, pinned: boolean): BoardCard {
  const lead = PROVIDER_TRAITS[family.row.provider].oneConversation
  return { ...family.placement, kind: 'session', family, key: family.row.cardKey, at: family.at, pinned, ...(lead && { lead }) }
}

/**
 * The board's cards, sorted for their columns (byBandThenNewest): every session family (sessionFamilies'
 * output over oneRowPerCard's rows, already filtered as the board shows it) on a card of its own unless its top session
 * is in one of Chad's groups; and a card for each group with a member here, lifted to its most pressing member
 * (groupPlacement). A side session is never a group member: only a family's top session is looked up. A group with no
 * member here is left out.
 */
export function arrangeBoard(families: SessionFamily[], layout: BoardLayout): BoardCard[] {
  const pinned = new Set(layout.pinned)
  const cards: BoardCard[] = []
  const membersOf = new Map<string, SessionFamily[]>()
  for (const family of families) {
    const key = family.row.cardKey
    const group = groupIdOf(layout, key)
    if (group === null) cards.push(sessionBoardCard(family, pinned.has(key) || pinned.has(childPinKey(key))))
    else membersOf.set(group, [...(membersOf.get(group) ?? []), family])
  }
  for (const group of layout.groups) {
    const members = membersOf.get(group.id)?.sort((a, b) => b.at - a.at)
    if (!members) continue
    const key = groupCardKey(group.id)
    // The one member the card opens and takes its reason from; newest first among equally explicit reasons.
    const waiting = waitingMember(members)
    cards.push({
      ...groupPlacement(members, waiting),
      kind: 'group',
      group,
      members,
      waitingOn: waiting ? familyOpens(waiting) : null,
      key,
      at: Math.max(...members.map((m) => m.at)),
      pinned: pinned.has(key),
    })
  }
  return cards.sort(byBandThenNewest)
}

/**
 * `items` (already in their fresh order) held to the order `shown` had: an item whose spot (who it is and where it sits)
 * is in `shown` keeps its place among the others that stayed, and an item that arrived goes before them, in its fresh
 * order (arrivals tie, so the stable sort keeps it).
 */
export function keepPlaces<T>(shown: T[], items: T[], spot: (item: T) => string): T[] {
  const was = new Map(shown.map((item, i) => [spot(item), i]))
  const place = new Map(items.map((item) => [item, was.get(spot(item)) ?? -1]))
  return [...items].sort((a, b) => place.get(a)! - place.get(b)!)
}

// A read parent can have unread children. Children are newest first and the projection
// keeps unchanged families by identity, so only a changed family needs a new lookup.
const unreadTimes = new WeakMap<SessionFamily, number>()
function unreadAt(family: SessionFamily) {
  if (!family.children.length) return family.placement.column === 'recent' && family.placement.unseen ? family.at : 0
  const cached = unreadTimes.get(family)
  if (cached !== undefined) return cached
  const own = family.ownPlacement
  const child = family.children.find(c => c.placement.column === 'recent' && c.placement.unseen)
  const at = Math.max(own.column === 'recent' && own.unseen ? Date.parse(activityAt(family.row)) : 0,
    child ? Date.parse(activityAt(child.row)) : 0)
  unreadTimes.set(family, at)
  return at
}

/** Only the Home column ranks unread output ahead of pins. Keep the shared layout
 * intact for tabs and other views. A newer, read member must not brighten a group. */
function recentCard(card: BoardCard): BoardCard {
  if (card.column !== 'recent' || card.lead) return card
  const at = card.kind === 'session' ? unreadAt(card.family)
    : card.members.reduce((latest, family) => Math.max(latest, unreadAt(family)), 0)
  return at && (!card.unseen || card.at !== at) ? { ...card, unseen: true, at } : card
}

// Reuse the board's existing stable sort. Only unread results move as new output arrives.
const homeBand = (card: BoardCard) =>
  card.lead ? 3 : card.column === 'recent' && card.unseen ? 2 : Number(card.pinned)

/**
 * Keep cards and group members in place while they work. New arrivals lead their band, and Previous work
 * always uses activity order. Inside each family, keep sessionFamilies' newest-first order even on live updates.
 */
export function steadyOrder(shown: BoardCard[], cards: BoardCard[]): BoardCard[] {
  const was = new Map(shown.map((c) => [c.key, c]))
  const previous = cards.filter((c) => c.column === 'previous')
  const held = cards.filter((c) => c.column !== 'previous').map((c): BoardCard => {
    if (c.kind === 'session') return recentCard(c)
    const prev = was.get(c.key)
    const prevMembers = prev?.kind === 'group' ? prev.members : []
    const members = keepPlaces(prevMembers, c.members, (m) => `${m.placement.column}|${m.row.cardKey}`)
    return recentCard({ ...c, members })
  })
  return [...keepPlaces(shown, held, (c) => `${c.column}|${c.pinned}|${c.key}`), ...previous].sort((a, b) => {
    const rank = homeBand(a)
    return homeBand(b) - rank || (rank === 2 ? b.at - a.at : 0)
  })
}

/**
 * Rebuild only changed cards when their places still hold. A change to membership, column,
 * band or an activity-sorted position needs the full ordering pass. The layout must be unchanged.
 */
export function patchSteadyCards(shown: BoardCard[], families: SessionFamily[]): BoardCard[] | undefined {
  const current = new Map<string, SessionFamily>()
  for (const family of families) current.set(family.row.cardKey, family)
  const unchanged = (member: SessionFamily) => current.get(member.row.cardKey) === member
  let count = 0
  let result: BoardCard[] | undefined
  for (let i = 0; i < shown.length; i++) {
    const card = shown[i]!
    count += card.kind === 'session' ? 1 : card.members.length
    if (card.kind === 'group') {
      // Group ties and arrivals depend on the original input order.
      if (!card.members.every(unchanged)) return
      continue
    }
    const family = current.get(card.key)
    if (family === card.family) continue
    if (!family || family.placement.column !== card.column || family.row.provider !== card.family.row.provider) return
    const next = recentCard(sessionBoardCard(family, card.pinned))
    if (homeBand(next) !== homeBand(card)) return
    if ((card.column === 'previous' || homeBand(card) === 2) && next.at !== card.at) return
    // Previous work uses the incoming row order to break ties in recorded activity.
    if (card.column === 'previous' && compareBoardRows(card.family.row, family.row) !== 0) return
    result ??= shown.slice()
    result[i] = next
  }
  return count === families.length ? result ?? shown : undefined
}

/** What a card is called: a group's label, else its session's title. */
export const cardTitle = (card: BoardCard): string => (card.kind === 'session' ? rowTitle(card.family.row) : card.group.label)

/**
 * The board's session families from its rows, as the board computes them at `now`: one row per card, side sessions
 * folded in, and Chad's pinned cards kept out of Previous work and past the board's age limit. The window's board and the menu bar both start here.
 */
export const boardFamilies = (rows: OutsideRow[], layout: BoardLayout, now: number): SessionFamily[] =>
  sessionFamilies(oneRowPerCard(rows), now, pinnedOnBoard(layout))

/**
 * The session a click on this card opens: the one that needs Chad when there is one (a side session, or a group's
 * waiting member), else a session card's own session. Null for a group with no member waiting.
 */
export function sessionToOpen(card: BoardCard): OutsideRow | null {
  if (card.kind === 'session') return familyOpens(card.family)
  return card.waitingOn
}
