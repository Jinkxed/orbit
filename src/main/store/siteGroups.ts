import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { SITE_GROUP_MAX } from '../../shared/siteGroups'
import type { SiteGroup, SiteLayout } from '../../shared/siteGroups'
import { stmt, transaction } from './sqlite'

/** Live site groups in creation order, their membership, and pinned site keys. */
export function siteLayout(db: DatabaseSync): SiteLayout {
  const groups = stmt(db, 'SELECT id, label FROM site_groups WHERE dissolved_at IS NULL ORDER BY created_at, id').all() as { id: string; label: string }[]
  const members = stmt(
    db,
    `SELECT m.site_key AS key, m.group_id AS groupId FROM site_group_members m
     JOIN site_groups g ON g.id = m.group_id WHERE g.dissolved_at IS NULL`,
  ).all() as { key: string; groupId: string }[]
  const pinned = sitePinKeys(db)
  return { groups, groupOf: Object.fromEntries(members.map((m) => [m.key, m.groupId])), ...(pinned.length ? { pinned } : {}) }
}

export function sitePinKeys(db: DatabaseSync): string[] {
  const rows = stmt(db, 'SELECT site_key FROM site_pins ORDER BY position').all() as { site_key: string }[]
  return rows.map((row) => row.site_key)
}

export function setSitePinned(db: DatabaseSync, key: string, pinned: boolean): boolean {
  const sql = pinned ? 'INSERT INTO site_pins (site_key) VALUES (?) ON CONFLICT(site_key) DO NOTHING' : 'DELETE FROM site_pins WHERE site_key = ?'
  return stmt(db, sql).run(key).changes !== 0
}

const groupOf = (db: DatabaseSync, key: string): string | null =>
  (stmt(db, 'SELECT group_id FROM site_group_members WHERE site_key = ?').get(key) as { group_id: string } | undefined)?.group_id ?? null

const memberCount = (db: DatabaseSync, groupId: string): number =>
  (stmt(db, 'SELECT count(*) AS n FROM site_group_members WHERE group_id = ?').get(groupId) as { n: number }).n

/** Throws unless the site group exists and is not dissolved. */
function assertLive(db: DatabaseSync, groupId: string): void {
  const row = stmt(db, 'SELECT dissolved_at FROM site_groups WHERE id = ?').get(groupId) as { dissolved_at: number | null } | undefined
  if (!row) throw new Error(`Unknown group ${groupId}`)
  if (row.dissolved_at !== null) throw new Error('That group is dissolved')
}

/** Soft deletes the group: dissolved_at is set and its sites are in no group again. */
function dissolve(db: DatabaseSync, groupId: string, now: number): void {
  stmt(db, 'UPDATE site_groups SET dissolved_at = ? WHERE id = ? AND dissolved_at IS NULL').run(now, groupId)
  stmt(db, 'DELETE FROM site_group_members WHERE group_id = ?').run(groupId)
}

/** Moves the site into groupId (null: out of any group); the group it leaves dissolves if under two remain. */
function move(db: DatabaseSync, key: string, groupId: string | null, now: number): void {
  const old = groupOf(db, key)
  if (old === groupId) return
  if (groupId === null) stmt(db, 'DELETE FROM site_group_members WHERE site_key = ?').run(key)
  else
    stmt(db, 'INSERT INTO site_group_members (site_key, group_id) VALUES (?, ?) ON CONFLICT(site_key) DO UPDATE SET group_id = excluded.group_id').run(
      key,
      groupId,
    )
  if (old !== null && memberCount(db, old) < 2) dissolve(db, old, now)
}

/**
 * Makes a group of these sites (at least two distinct keys) under label. Each site moves out of its old group, and an
 * old group left with fewer than two sites dissolves.
 */
export function makeSiteGroup(db: DatabaseSync, keys: string[], label: string, now = Date.now()): SiteGroup {
  return transaction(db, () => {
    if (new Set(keys).size !== keys.length || keys.length < 2) throw new Error('A group needs at least two distinct sites')
    const id = randomUUID()
    stmt(db, 'INSERT INTO site_groups (id, label, created_at) VALUES (?, ?, ?)').run(id, label, now)
    for (const key of keys) move(db, key, id, now)
    return { id, label }
  })
}

/**
 * Puts a site in a live group, moving it out of its old one (which dissolves if under two remain). Throws for an
 * unknown or dissolved group, and for a group already holding SITE_GROUP_MAX sites unless the site is one.
 */
export function joinSiteGroup(db: DatabaseSync, key: string, groupId: string, now = Date.now()): void {
  transaction(db, () => {
    assertLive(db, groupId)
    if (memberCount(db, groupId) >= SITE_GROUP_MAX && groupOf(db, key) !== groupId) throw new Error('That group is full')
    move(db, key, groupId, now)
  })
}

/** Takes a site out of its group; the group dissolves if fewer than two sites remain. A site in no group is left as is. */
export function leaveSiteGroup(db: DatabaseSync, key: string, now = Date.now()): void {
  transaction(db, () => move(db, key, null, now))
}

/** Renames a live site group. Throws for an unknown or dissolved group. */
export function renameSiteGroup(db: DatabaseSync, groupId: string, label: string): void {
  transaction(db, () => {
    assertLive(db, groupId)
    stmt(db, 'UPDATE site_groups SET label = ? WHERE id = ?').run(label, groupId)
  })
}

/** Dissolves the site group outright; its sites are in no group again. Throws for an unknown group; a dissolved one stays as is. */
export function ungroupSites(db: DatabaseSync, groupId: string, now = Date.now()): void {
  transaction(db, () => {
    if (!stmt(db, 'SELECT 1 FROM site_groups WHERE id = ?').get(groupId)) throw new Error(`Unknown group ${groupId}`)
    dissolve(db, groupId, now)
  })
}
