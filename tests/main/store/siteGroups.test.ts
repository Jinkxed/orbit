// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { joinSiteGroup, leaveSiteGroup, makeSiteGroup, renameSiteGroup, setSitePinned, siteLayout, sitePinKeys, ungroupSites } from '../../../src/main/store/siteGroups'
import { SITE_GROUP_MAX } from '../../../src/shared/siteGroups'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-site-groups-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const A = 'claude-artifacts:a1'
const B = 'chatgpt-sites:b2'
const C = 'collection:acme:c3'
const D = 'claude-artifacts:d4'
const E = 'chatgpt-sites:e5'

const groupRow = (id: string) => db.prepare('SELECT label, created_at, dissolved_at FROM site_groups WHERE id = ?').get(id) as {
  label: string
  created_at: number
  dissolved_at: number | null
}
/** Every member row as stored, site key to group id: a site in no group has none. */
const memberRows = () =>
  Object.fromEntries((db.prepare('SELECT site_key, group_id FROM site_group_members').all() as { site_key: string; group_id: string }[]).map((r) => [r.site_key, r.group_id]))
const groupCount = () => (db.prepare('SELECT count(*) AS n FROM site_groups').get() as { n: number }).n

describe('site groups', () => {
  it('starts empty', () => {
    expect(siteLayout(db)).toEqual({ groups: [], groupOf: {} })
  })

  it('makes a group of two sites under its label', () => {
    const g = makeSiteGroup(db, [A, B], 'Launch', 100)
    expect(g).toEqual({ id: expect.any(String), label: 'Launch' })
    expect(siteLayout(db)).toEqual({ groups: [g], groupOf: { [A]: g.id, [B]: g.id } })
    expect(groupRow(g.id)).toEqual({ label: 'Launch', created_at: 100, dissolved_at: null })
  })

  it('refuses one site or a site named twice, storing nothing', () => {
    expect(() => makeSiteGroup(db, [A], 'One')).toThrow('A group needs at least two distinct sites')
    expect(() => makeSiteGroup(db, [A, A], 'Twice')).toThrow('A group needs at least two distinct sites')
    expect(() => makeSiteGroup(db, [], 'None')).toThrow('A group needs at least two distinct sites')
    expect(groupCount()).toBe(0)
    expect(memberRows()).toEqual({})
  })

  it('making a group takes its sites out of their old groups; one left under two sites dissolves', () => {
    const g1 = makeSiteGroup(db, [A, B], 'First', 100)
    const g2 = makeSiteGroup(db, [C, D, E], 'Second', 200)
    const g3 = makeSiteGroup(db, [A, C], 'Third', 300)
    // g1 kept only B and dissolved; g2 kept D and E.
    expect(siteLayout(db)).toEqual({ groups: [g2, g3], groupOf: { [D]: g2.id, [E]: g2.id, [A]: g3.id, [C]: g3.id } })
    expect(groupRow(g1.id)).toEqual({ label: 'First', created_at: 100, dissolved_at: 300 })
    expect(memberRows()).toEqual({ [A]: g3.id, [C]: g3.id, [D]: g2.id, [E]: g2.id })
  })

  it('a new group of both sites of an old one dissolves the old one and keeps both', () => {
    const g1 = makeSiteGroup(db, [A, B], 'First', 100)
    const g2 = makeSiteGroup(db, [A, B, C], 'Wider', 200)
    expect(siteLayout(db)).toEqual({ groups: [g2], groupOf: { [A]: g2.id, [B]: g2.id, [C]: g2.id } })
    expect(groupRow(g1.id).dissolved_at).toBe(200)
  })

  it('lists live groups in the order made, then by id', () => {
    const late = makeSiteGroup(db, [A, B], 'Late', 300)
    const early = makeSiteGroup(db, [C, D], 'Early', 100)
    expect(siteLayout(db).groups).toEqual([early, late])
  })
})

describe('join', () => {
  it('puts a site in a group', () => {
    const g = makeSiteGroup(db, [A, B], 'Launch', 100)
    joinSiteGroup(db, C, g.id, 200)
    expect(siteLayout(db)).toEqual({ groups: [g], groupOf: { [A]: g.id, [B]: g.id, [C]: g.id } })
  })

  it('moves a site out of its old group, which dissolves once under two sites remain', () => {
    const g1 = makeSiteGroup(db, [A, B], 'First', 100)
    const g2 = makeSiteGroup(db, [C, D], 'Second', 200)
    joinSiteGroup(db, A, g2.id, 300)
    expect(siteLayout(db)).toEqual({ groups: [g2], groupOf: { [A]: g2.id, [C]: g2.id, [D]: g2.id } })
    expect(groupRow(g1.id).dissolved_at).toBe(300)
    // B, left alone in the dissolved group, is in no group and has no row.
    expect(memberRows()).toEqual({ [A]: g2.id, [C]: g2.id, [D]: g2.id })
  })

  it('moving a site out of a group of three leaves that group live', () => {
    const g1 = makeSiteGroup(db, [A, B, C], 'First', 100)
    const g2 = makeSiteGroup(db, [D, E], 'Second', 200)
    joinSiteGroup(db, A, g2.id, 300)
    expect(siteLayout(db)).toEqual({ groups: [g1, g2], groupOf: { [B]: g1.id, [C]: g1.id, [A]: g2.id, [D]: g2.id, [E]: g2.id } })
  })

  it('joining the group a site is already in changes nothing', () => {
    const g = makeSiteGroup(db, [A, B], 'Launch', 100)
    joinSiteGroup(db, A, g.id, 200)
    expect(siteLayout(db)).toEqual({ groups: [g], groupOf: { [A]: g.id, [B]: g.id } })
    expect(groupRow(g.id).dissolved_at).toBeNull()
  })

  it('refuses an unknown or dissolved group, changing nothing', () => {
    expect(() => joinSiteGroup(db, A, 'no-such-group')).toThrow('Unknown group no-such-group')
    const g = makeSiteGroup(db, [A, B], 'Launch', 100)
    ungroupSites(db, g.id, 200)
    expect(() => joinSiteGroup(db, C, g.id)).toThrow('That group is dissolved')
    expect(siteLayout(db)).toEqual({ groups: [], groupOf: {} })
    expect(memberRows()).toEqual({})
  })

  it('refuses a full group unless the site is already in it', () => {
    const keys = Array.from({ length: SITE_GROUP_MAX }, (_, i) => `claude-artifacts:${i}`)
    const g = makeSiteGroup(db, keys, 'Full', 100)
    expect(() => joinSiteGroup(db, A, g.id)).toThrow('That group is full')
    expect(siteLayout(db).groupOf[A]).toBeUndefined()
    joinSiteGroup(db, keys[0]!, g.id)
    expect(Object.keys(siteLayout(db).groupOf)).toHaveLength(SITE_GROUP_MAX)
  })
})

describe('leave', () => {
  it('takes a site out of a group of three, which stays live', () => {
    const g = makeSiteGroup(db, [A, B, C], 'Launch', 100)
    leaveSiteGroup(db, C, 200)
    expect(siteLayout(db)).toEqual({ groups: [g], groupOf: { [A]: g.id, [B]: g.id } })
    expect(memberRows()).toEqual({ [B]: g.id, [A]: g.id })
  })

  it('dissolves a group left with fewer than two sites', () => {
    const g = makeSiteGroup(db, [A, B], 'Launch', 100)
    leaveSiteGroup(db, A, 200)
    expect(siteLayout(db)).toEqual({ groups: [], groupOf: {} })
    expect(groupRow(g.id)).toEqual({ label: 'Launch', created_at: 100, dissolved_at: 200 })
    expect(memberRows()).toEqual({})
  })

  it('leaves a site in no group as is', () => {
    const g = makeSiteGroup(db, [A, B], 'Launch', 100)
    leaveSiteGroup(db, C, 200)
    expect(siteLayout(db)).toEqual({ groups: [g], groupOf: { [A]: g.id, [B]: g.id } })
    expect(groupRow(g.id).dissolved_at).toBeNull()
  })
})

describe('rename', () => {
  it('renames a live group', () => {
    const g = makeSiteGroup(db, [A, B], 'Launch', 100)
    renameSiteGroup(db, g.id, 'Docs')
    expect(siteLayout(db)).toEqual({ groups: [{ id: g.id, label: 'Docs' }], groupOf: { [A]: g.id, [B]: g.id } })
  })

  it('refuses an unknown or dissolved group, keeping its label', () => {
    expect(() => renameSiteGroup(db, 'no-such-group', 'Docs')).toThrow('Unknown group no-such-group')
    const g = makeSiteGroup(db, [A, B], 'Launch', 100)
    ungroupSites(db, g.id, 200)
    expect(() => renameSiteGroup(db, g.id, 'Docs')).toThrow('That group is dissolved')
    expect(groupRow(g.id).label).toBe('Launch')
  })
})

describe('ungroup', () => {
  it('dissolves the group: soft deleted, its sites in no group, other groups untouched', () => {
    const g1 = makeSiteGroup(db, [A, B, C], 'First', 100)
    const g2 = makeSiteGroup(db, [D, E], 'Second', 200)
    ungroupSites(db, g1.id, 300)
    expect(siteLayout(db)).toEqual({ groups: [g2], groupOf: { [D]: g2.id, [E]: g2.id } })
    expect(groupRow(g1.id)).toEqual({ label: 'First', created_at: 100, dissolved_at: 300 })
    expect(memberRows()).toEqual({ [D]: g2.id, [E]: g2.id })
  })

  it('refuses an unknown group; a dissolved one stays as it was', () => {
    expect(() => ungroupSites(db, 'no-such-group')).toThrow('Unknown group no-such-group')
    const g = makeSiteGroup(db, [A, B], 'Launch', 100)
    ungroupSites(db, g.id, 200)
    ungroupSites(db, g.id, 300)
    expect(groupRow(g.id).dissolved_at).toBe(200)
  })

  it('a dissolved group never comes back: its sites group again only in a new group', () => {
    const g = makeSiteGroup(db, [A, B], 'Launch', 100)
    ungroupSites(db, g.id, 200)
    const again = makeSiteGroup(db, [A, B], 'Launch', 300)
    expect(again.id).not.toBe(g.id)
    expect(siteLayout(db)).toEqual({ groups: [again], groupOf: { [A]: again.id, [B]: again.id } })
  })
})

describe('layout', () => {
  it('leaves out dissolved groups and any member row that still names one', () => {
    const live = makeSiteGroup(db, [A, B], 'Live', 100)
    const gone = makeSiteGroup(db, [C, D], 'Gone', 200)
    ungroupSites(db, gone.id, 300)
    // A row naming a dissolved group (which the store never leaves) still shows no group.
    db.prepare('INSERT INTO site_group_members (site_key, group_id) VALUES (?, ?)').run(E, gone.id)
    expect(siteLayout(db)).toEqual({ groups: [live], groupOf: { [A]: live.id, [B]: live.id } })
  })
})

describe('site pins', () => {
  it('persists unique pins in insertion order across reopening, independently of groups', () => {
    const g = makeSiteGroup(db, [A, B], 'Launch')
    setSitePinned(db, B, true)
    setSitePinned(db, C, true)
    setSitePinned(db, A, true)
    setSitePinned(db, B, true)
    expect(sitePinKeys(db)).toEqual([B, C, A])
    expect(siteLayout(db)).toEqual({ groups: [g], groupOf: { [A]: g.id, [B]: g.id }, pinned: [B, C, A] })
    setSitePinned(db, C, false)
    setSitePinned(db, D, false)
    setSitePinned(db, C, true)
    ungroupSites(db, g.id)
    db.close()
    db = openDb(dbPath())
    expect(siteLayout(db)).toEqual({ groups: [], groupOf: {}, pinned: [B, A, C] })

    for (const key of [B, A, C]) setSitePinned(db, key, false)
    expect(sitePinKeys(db)).toEqual([])
    expect(siteLayout(db)).toEqual({ groups: [], groupOf: {} })
  })
})
