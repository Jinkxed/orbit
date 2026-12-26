import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { childPinCardKey, childPinKey, GROUP_KEYS_MAX, groupCardKey, isSessionCardKey, parseCardKey, sessionCardKey } from '../../shared/board'
import type { BoardGroup, BoardLayout, Provider } from '../../shared/types'
import { afterCommit, stmt, transaction } from './sqlite'

// A read token expires after any committed arrangement change, even if the board later looks identical.
const revisions = new WeakMap<DatabaseSync, string>()

export function boardRevision(db: DatabaseSync): string {
  let revision = revisions.get(db)
  if (!revision) revisions.set(db, revision = randomUUID())
  return revision
}

function writeBoard<T>(db: DatabaseSync, write: () => T): T {
  return transaction(db, () => {
    const result = write()
    afterCommit(db, () => revisions.delete(db))
    return result
  })
}

// A scan can discover a parent long after the card was pinned. Resolve the
// tab on read, retaining the original storage key for reordering older pins.
export function pinnedKeys(db: DatabaseSync): Map<string, string> {
  const rows = stmt(db, 'SELECT card_key AS key FROM board_cards WHERE pinned_at IS NOT NULL ORDER BY pin_position, card_key')
    .all() as { key: string }[]
  const keys = new Set(rows.map(({ key }) => key))
  const pins = new Map<string, string>()
  for (const key of keys) {
    if (isSessionCardKey(key) && keys.has(childPinKey(key))) continue
    pins.set(pinKey(db, key), key)
  }
  return pins
}

/** Chad's live groups (dissolved ones left out), which live group each session card is in, and the pins in tab order. */
export function boardLayout(db: DatabaseSync, pins = pinnedKeys(db)): BoardLayout {
  const groups = stmt(db, 'SELECT id, label FROM board_groups WHERE dissolved_at IS NULL ORDER BY created_at, id').all() as { id: string; label: string }[]
  const members = stmt(
    db,
    `SELECT c.card_key AS key, c.group_id AS groupId FROM board_cards c
     JOIN board_groups g ON g.id = c.group_id WHERE g.dissolved_at IS NULL`,
  ).all() as { key: string; groupId: string }[]
  return { groups, groupOf: Object.fromEntries(members.map((m) => [m.key, m.groupId])), pinned: [...pins.keys()] }
}

/**
 * The card's key as stored now: a `run:<id>` key the run has outgrown (its native ref arrived since the renderer read
 * it) becomes `provider:nativeRef`. Any other key, and a run key of an unknown run, is returned as is.
 */
function currentKey(db: DatabaseSync, key: string): string {
  const child = childPinCardKey(key)
  const card = parseCardKey(child ?? key)
  const current = card?.kind === 'run' ? runCardKey(db, card.runId) : null
  return current ? (child ? childPinKey(current) : current) : key
}

/** A run's card key as stored now: `provider:nativeRef` once its native ref is known, else `run:<id>`; null for an unknown run. */
export function runCardKey(db: DatabaseSync, runId: string): string | null {
  const run = stmt(db, 'SELECT provider, native_ref FROM runs WHERE id = ?').get(runId) as { provider: Provider; native_ref: string | null } | undefined
  return run ? sessionCardKey(run.provider, run.native_ref, runId) : null
}

/** A side session keeps a direct tab when its standalone card folds back into its parent's family. */
export function pinKey(db: DatabaseSync, key: string): string {
  const card = parseCardKey(key)
  if (card?.kind === 'run') {
    return stmt(db, 'SELECT 1 FROM runs WHERE id = ? AND parent_ref IS NOT NULL').get(card.runId) ? childPinKey(key) : key
  }
  if (card?.kind !== 'session') return key
  const side = stmt(db, `SELECT 1 FROM runs WHERE provider = ? AND native_ref = ? AND parent_ref IS NOT NULL
    UNION ALL SELECT 1 FROM external_sessions WHERE provider = ? AND native_ref = ? AND parent_ref IS NOT NULL LIMIT 1`)
    .get(card.provider, card.nativeRef, card.provider, card.nativeRef)
  return side ? childPinKey(key) : key
}

const groupOf = (db: DatabaseSync, key: string): string | null =>
  (stmt(db, 'SELECT group_id FROM board_cards WHERE card_key = ?').get(key) as { group_id: string | null } | undefined)?.group_id ?? null

const isPinned = (db: DatabaseSync, key: string): boolean =>
  stmt(db, 'SELECT 1 FROM board_cards WHERE card_key = ? AND pinned_at IS NOT NULL').get(key) !== undefined

export function pinnedOnBoard(db: DatabaseSync, key: string): boolean {
  const group = groupOf(db, key)
  return isPinned(db, group ? groupCardKey(group) : key) || isPinned(db, childPinKey(key))
}

const memberCount = (db: DatabaseSync, groupId: string): number =>
  (stmt(db, 'SELECT count(*) AS n FROM board_cards WHERE group_id = ?').get(groupId) as { n: number }).n

/** Whether the Home group exists and is not dissolved. */
export const isLiveGroup = (db: DatabaseSync, groupId: string): boolean =>
  stmt(db, 'SELECT 1 FROM board_groups WHERE id = ? AND dissolved_at IS NULL').get(groupId) !== undefined

/** Throws unless the group exists and is not dissolved. */
function assertLive(db: DatabaseSync, groupId: string): void {
  const row = stmt(db, 'SELECT dissolved_at FROM board_groups WHERE id = ?').get(groupId) as { dissolved_at: number | null } | undefined
  if (!row) throw new Error(`Unknown group ${groupId}`)
  if (row.dissolved_at !== null) throw new Error('That group is dissolved')
}

/** Puts the card in the group (null takes it out of any), keeping its pin. */
function setGroup(db: DatabaseSync, key: string, groupId: string | null): void {
  stmt(db, 'INSERT INTO board_cards (card_key, group_id) VALUES (?, ?) ON CONFLICT(card_key) DO UPDATE SET group_id = excluded.group_id').run(
    key,
    groupId,
  )
}

/**
 * Ends each board write that changes a group or takes a pin away (pinning refuses a grouped card, and moving a pin
 * changes only places). A card in a live group carries no pin, since the group's pin covers it: a live group with no
 * pin first takes the pin (time and tab place) of its pinned member first in tab order, so what Chad pinned stays a
 * tab; then members' pins go, and rows holding neither a group nor a pin are removed.
 */
function settle(db: DatabaseSync): void {
  // The bound prefix turns a group id into its card key, as groupCardKey does.
  stmt(
    db,
    `INSERT INTO board_cards (card_key, pinned_at, pin_position)
     SELECT group_key, pinned_at, pin_position FROM (
       SELECT ? || c.group_id AS group_key, c.pinned_at, c.pin_position,
              row_number() OVER (PARTITION BY c.group_id ORDER BY c.pin_position, c.card_key) AS n
       FROM board_cards c JOIN board_groups g ON g.id = c.group_id
       WHERE g.dissolved_at IS NULL AND c.pinned_at IS NOT NULL
     ) WHERE n = 1 AND NOT EXISTS (SELECT 1 FROM board_cards p WHERE p.card_key = group_key AND p.pinned_at IS NOT NULL)
     ON CONFLICT(card_key) DO UPDATE SET pinned_at = excluded.pinned_at, pin_position = excluded.pin_position`,
  ).run(groupCardKey(''))
  stmt(db, 'UPDATE board_cards SET pinned_at = NULL, pin_position = NULL WHERE group_id IS NOT NULL AND pinned_at IS NOT NULL').run()
  stmt(db, 'DELETE FROM board_cards WHERE group_id IS NULL AND pinned_at IS NULL').run()
}

/** Pins the card at this time and tab position, keeping its group. */
function setPin(db: DatabaseSync, key: string, pinnedAt: number, position: number | null): void {
  stmt(
    db,
    `INSERT INTO board_cards (card_key, pinned_at, pin_position) VALUES (?, ?, ?)
     ON CONFLICT(card_key) DO UPDATE SET pinned_at = excluded.pinned_at, pin_position = excluded.pin_position`,
  ).run(key, pinnedAt, position)
}

const unpin = (db: DatabaseSync, key: string): void => {
  stmt(db, 'UPDATE board_cards SET pinned_at = NULL, pin_position = NULL WHERE card_key = ?').run(key)
}

/** Soft deletes the group: dissolved_at is set, its members are on their own cards again and its own pin goes. */
function dissolve(db: DatabaseSync, groupId: string, now: number): void {
  stmt(db, 'UPDATE board_groups SET dissolved_at = ? WHERE id = ? AND dissolved_at IS NULL').run(now, groupId)
  stmt(db, 'UPDATE board_cards SET group_id = NULL WHERE group_id = ?').run(groupId)
  unpin(db, groupCardKey(groupId))
}

/** Dissolves the group when fewer than two cards are left in it. */
function dissolveIfUnderTwo(db: DatabaseSync, groupId: string, now: number): void {
  if (memberCount(db, groupId) < 2) dissolve(db, groupId, now)
}

// Explicitly grouping a standalone side card transfers its pin just like a
// regular card. A direct pin added after grouping stays independent.
function prepareGroupPin(db: DatabaseSync, key: string): void {
  const direct = childPinKey(key)
  if (groupOf(db, key) === null && isPinned(db, direct)) {
    stmt(db, 'UPDATE OR REPLACE board_cards SET card_key = ? WHERE card_key = ?').run(key, direct)
  }
}

/** Moves the card into groupId (null: out of any group); the group it leaves dissolves if under two remain. */
function move(db: DatabaseSync, key: string, groupId: string | null, now: number): void {
  const old = groupOf(db, key)
  if (old === groupId) return
  setGroup(db, key, groupId)
  if (old !== null) dissolveIfUnderTwo(db, old, now)
}

/**
 * Makes a group of these session cards (at least two distinct keys) under label. Each card moves out of its old group,
 * and an old group left with fewer than two cards dissolves. The cards' pins go to the group (settle).
 */
export function makeGroup(db: DatabaseSync, keys: string[], label: string, now = Date.now()): BoardGroup {
  return writeBoard(db, () => {
    const cards = keys.map((key) => currentKey(db, key))
    if (new Set(cards).size !== cards.length || cards.length < 2) throw new Error('A group needs at least two distinct cards')
    const id = randomUUID()
    stmt(db, 'INSERT INTO board_groups (id, label, created_at) VALUES (?, ?, ?)').run(id, label, now)
    // Moving a member can dissolve its previous group. Resolve all pins first.
    for (const key of cards) prepareGroupPin(db, key)
    for (const key of cards) move(db, key, id, now)
    settle(db)
    return { id, label }
  })
}

/**
 * Adds a session card to a live group, moving it out of its old one; its pin goes to the group (settle).
 * Throws for an unknown or dissolved group, and for a group already holding GROUP_KEYS_MAX cards unless the card is one.
 */
export function joinGroup(db: DatabaseSync, key: string, groupId: string, now = Date.now()): void {
  writeBoard(db, () => {
    assertLive(db, groupId)
    const card = currentKey(db, key)
    if (memberCount(db, groupId) >= GROUP_KEYS_MAX && groupOf(db, card) !== groupId) throw new Error('That group is full')
    prepareGroupPin(db, card)
    move(db, card, groupId, now)
    settle(db)
  })
}

/** Takes a session card out of its group; the group dissolves if fewer than two cards remain. A card in no group is left as is. */
export function leaveGroup(db: DatabaseSync, key: string, now = Date.now()): void {
  writeBoard(db, () => {
    move(db, currentKey(db, key), null, now)
    settle(db)
  })
}

/**
 * Takes a card that left the board for good (a dismissed session) out of its group, which dissolves if fewer than two
 * cards remain, and unpins it.
 */
export function dropCard(db: DatabaseSync, key: string, now = Date.now()): void {
  writeBoard(db, () => {
    move(db, key, null, now)
    unpin(db, key)
    unpin(db, childPinKey(key))
    settle(db)
  })
}

/** Renames a live group. Throws for an unknown or dissolved group. */
export function renameGroup(db: DatabaseSync, groupId: string, label: string): void {
  writeBoard(db, () => {
    assertLive(db, groupId)
    stmt(db, 'UPDATE board_groups SET label = ? WHERE id = ?').run(label, groupId)
  })
}

/** Dissolves the group outright; its cards are on their own again. Throws for an unknown group; a dissolved one stays as is. */
export function ungroup(db: DatabaseSync, groupId: string, now = Date.now()): void {
  writeBoard(db, () => {
    if (!stmt(db, 'SELECT 1 FROM board_groups WHERE id = ?').get(groupId)) throw new Error(`Unknown group ${groupId}`)
    dissolve(db, groupId, now)
    settle(db)
  })
}

/**
 * Pins or unpins a card or child thread. The standalone card and direct child pin are two ways to pin the same session.
 * A new pin goes last; a repeated pin keeps its time and place.
 * A group's key must name a live group.
 */
export function setPinned(db: DatabaseSync, cardKey: string, pinned: boolean, now = Date.now()): void {
  writeBoard(db, () => {
    const key = currentKey(db, cardKey)
    const alias = childPinCardKey(key) ?? (isSessionCardKey(key) ? childPinKey(key) : null)
    if (pinned) {
      const card = parseCardKey(key)
      if (card?.kind === 'group') assertLive(db, card.groupId)
      // A group's members carry no pin: the group's pin covers them.
      if (groupOf(db, key) !== null) throw new Error('A card in a group is pinned through its group')
      if (isPinned(db, key) || (alias !== null && isPinned(db, alias))) return
      const { last } = stmt(db, 'SELECT COALESCE(MAX(pin_position), 0) AS last FROM board_cards').get() as { last: number }
      setPin(db, key, now, last + 1)
    } else {
      unpin(db, key)
      if (alias !== null) unpin(db, alias)
      settle(db)
    }
  })
}

/**
 * Moves a pinned card's tab to just before another pinned card's tab, or to the end of the pinned tabs when beforeKey
 * is null, renumbering every pin from 1 in tab order. Moving a tab before itself changes nothing. Throws, changing
 * nothing, when either key is not a pinned card.
 */
export function movePin(db: DatabaseSync, cardKey: string, beforeCardKey: string | null): void {
  writeBoard(db, () => {
    const pins = pinnedKeys(db)
    const resolve = (key: string) => pinKey(db, currentKey(db, key))
    const key = resolve(cardKey)
    const beforeKey = beforeCardKey === null ? null : resolve(beforeCardKey)
    const order = [...pins.keys()]
    for (const k of [key, beforeKey]) if (k !== null && !order.includes(k)) throw new Error(`${k} is not pinned`)
    if (key === beforeKey) return
    const rest = order.filter((k) => k !== key)
    rest.splice(beforeKey === null ? rest.length : rest.indexOf(beforeKey), 0, key)
    rest.forEach((k, i) => stmt(db, 'UPDATE board_cards SET pin_position = ? WHERE card_key = ?').run(i + 1, pins.get(k)!))
  })
}

/**
 * Moves a card's group and pin from one key to another: a run's `run:<id>` to `provider:nativeRef` once its native ref
 * is known. The pin keeps its place in the tab order. Where both keys hold something, the old key's group and pin win;
 * a group left with fewer than two cards that way dissolves. A card that ends up both grouped and pinned hands its pin
 * to the group (settle). Returns whether the old key held anything to move.
 */
export function rekeyCard(db: DatabaseSync, from: string, to: string, now = Date.now()): boolean {
  if (from === to) return false
  return writeBoard(db, () => {
    // Direct child pins have no group. As with card pins, the old key's pin and position win if both exist.
    const childMoved = stmt(db, 'UPDATE OR REPLACE board_cards SET card_key = ? WHERE card_key = ?').run(childPinKey(to), childPinKey(from)).changes
    const old = stmt(db, 'SELECT group_id, pinned_at, pin_position FROM board_cards WHERE card_key = ?').get(from) as
      | { group_id: string | null; pinned_at: number | null; pin_position: number | null }
      | undefined
    if (!old) return Number(childMoved) > 0
    stmt(db, 'DELETE FROM board_cards WHERE card_key = ?').run(from)
    if (old.group_id !== null) move(db, to, old.group_id, now)
    if (old.pinned_at !== null) setPin(db, to, old.pinned_at, old.pin_position)
    // Both keys in one group leave it one card short.
    if (old.group_id !== null) dissolveIfUnderTwo(db, old.group_id, now)
    // A pin landing on a member, or a member landing on a pin, goes to its group as a joining card's does.
    settle(db)
    return true
  })
}
