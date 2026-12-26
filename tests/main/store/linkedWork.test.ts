// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openDb } from '../../../src/main/store/db'
import { upsertExternalSession } from '../../../src/main/store/external'
import { linkedWork, linkReviewedWork, linkWork, objectKey, objectUrl, onSessionLinksMoved, reviewedLinkedWork, unlinkWork } from '../../../src/main/store/linkedWork'
import { createRun, getRun, setNativeRef } from '../../../src/main/store/runs'
import { transaction } from '../../../src/main/store/sqlite'
import type { LinkedWorkSource, NonSessionKind } from '../../../src/shared/linkedWork'

let db: DatabaseSync
let root: string
let file: string
const task = 'orbit://task/example'
const session = 'orbit://session/codex/example'
const replacement = 'orbit://session/codex/replacement'
const group = 'orbit://group/example'

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-linked-work-'))
  file = join(root, 'orbit.db')
  db = openDb(file)
})

afterEach(() => {
  db.close()
  rmSync(root, { recursive: true, force: true })
})

function restart(): void {
  db.close()
  db = openDb(file)
}

it('stores one canonical pair, keeping the original source on duplicate or reverse adds', () => {
  expect(linkWork(db, task, '  ORBIT://session/codex/example  ', 'manual')).toBe(true)
  expect(linkWork(db, session, task, 'agent')).toBe(false)
  expect(linkWork(db, group, session, 'agent')).toBe(true)
  expect(linkWork(db, session, group, 'manual')).toBe(false)
  expect(linkedWork(db, session)).toEqual([{ url: group, source: 'agent' }, { url: task, source: 'manual' }])
  expect(linkedWork(db, task)).toEqual([{ url: session, source: 'manual' }])
  expect(linkedWork(db, group)).toEqual([{ url: session, source: 'agent' }])
  expect(db.prepare('SELECT count(*) AS count FROM linked_work').get()?.count).toBe(2)
})

it('preserves dismissal on refresh and restart until a person restores the link', () => {
  const site = objectUrl(db, 'site', 'https://example.test/page')
  expect(linkWork(db, task, site, 'agent')).toBe(true)
  expect(linkWork(db, group, task, 'manual')).toBe(true)
  expect(unlinkWork(db, site, task)).toBe(true)
  expect(unlinkWork(db, task, site)).toBe(false)
  expect(linkWork(db, site, task, 'agent')).toBe(false)
  restart()
  expect(linkWork(db, task, site, 'agent')).toBe(false)
  expect(linkedWork(db, site)).toEqual([])
  expect(linkedWork(db, task)).toEqual([{ url: group, source: 'manual' }])
  expect(objectKey(db, site)).toBe('https://example.test/page')
  expect(objectKey(db, task)).toBe('example')
  expect(linkWork(db, task, site, 'manual')).toBe(true)
  expect(linkedWork(db, site)).toEqual([{ url: task, source: 'manual' }])
})

function sessionRun() {
  const run = createRun(db, { instruction: 'Example', provider: 'codex', model: 'fixture', effort: null, permissionProfile: 'auto', folder: root })
  setNativeRef(db, run.id, 'example')
  return run
}

it('reports only affected neighbors after a replacement commits', () => {
  const run = createRun(db, { provider: 'codex', nativeRef: 'example', instruction: 'Fixture', model: 'fixture',
    effort: null, permissionProfile: 'auto', folder: '/fixture' })
  const notify = vi.fn()
  onSessionLinksMoved(db, notify)
  linkWork(db, session, task, 'manual')
  linkWork(db, group, task, 'manual')
  expect(() => transaction(db, () => {
    setNativeRef(db, run.id, 'replacement')
    throw new Error('rollback')
  })).toThrow('rollback')
  expect(notify).not.toHaveBeenCalled()
  setNativeRef(db, run.id, 'replacement')
  expect(notify).toHaveBeenCalledExactlyOnceWith({ previous: session, replacement, neighbors: [task] })
})

it('moves links to a replacement ref, coalesces duplicates and keeps dismissals from either side', () => {
  const run = sessionRun()
  const midpoint = 'orbit://session/codex/midpoint'
  const otherTask = 'orbit://task/other'
  linkWork(db, session, midpoint, 'manual')
  linkWork(db, session, group, 'manual')
  linkWork(db, replacement, group, 'agent')
  linkWork(db, session, task, 'agent')
  linkWork(db, replacement, task, 'manual')
  unlinkWork(db, session, task)
  linkWork(db, session, otherTask, 'manual')
  linkWork(db, replacement, otherTask, 'agent')
  unlinkWork(db, replacement, otherTask)
  linkWork(db, session, replacement, 'manual')

  setNativeRef(db, run.id, 'replacement')
  restart()

  expect(getRun(db, run.id)?.nativeRef).toBe('replacement')
  expect(linkedWork(db, session)).toEqual([])
  expect(linkedWork(db, replacement)).toEqual([{ url: group, source: 'agent' }, { url: midpoint, source: 'manual' }])
  expect(linkedWork(db, midpoint)).toEqual([{ url: replacement, source: 'manual' }])
  expect(linkWork(db, replacement, task, 'agent')).toBe(false)
  expect(linkWork(db, replacement, otherTask, 'agent')).toBe(false)
  expect(db.prepare('SELECT count(*) AS count FROM linked_work').get()?.count).toBe(4)
})

it.each(['run', 'outside session'] as const)('keeps links when the old ref still opens through another %s', (owner) => {
  const run = sessionRun()
  if (owner === 'run') sessionRun()
  else upsertExternalSession(db, { provider: 'codex', nativeRef: 'example', folder: root, title: null, firstMessage: 'Example', lastActivityAt: 1 })
  linkWork(db, session, task, 'manual')

  setNativeRef(db, run.id, 'replacement')

  expect(getRun(db, run.id)?.nativeRef).toBe('replacement')
  expect(linkedWork(db, task)).toEqual([{ url: session, source: 'manual' }])
  expect(linkedWork(db, replacement)).toEqual([])
})

it('keeps links when a replacement ref cannot be addressed', () => {
  const run = sessionRun()
  linkWork(db, session, task, 'manual')

  setNativeRef(db, run.id, 'replacement ')

  expect(linkedWork(db, task)).toEqual([{ url: session, source: 'manual' }])
  expect(linkedWork(db, replacement)).toEqual([])
})

it('rolls back the native ref and the original link if the replacement write fails', () => {
  const run = sessionRun()
  linkWork(db, session, task, 'manual')
  db.exec(`CREATE TEMP TRIGGER reject_replacement BEFORE INSERT ON linked_work
    WHEN new.first_url = 'orbit://session/codex/replacement'
    BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END`)

  expect(() => setNativeRef(db, run.id, 'replacement')).toThrow('fixture write failed')
  expect(getRun(db, run.id)?.nativeRef).toBe('example')
  expect(linkedWork(db, task)).toEqual([{ url: session, source: 'manual' }])
})

it('seeks both endpoints and moves only active and dismissed links for the old ref', () => {
  const run = sessionRun()
  const intermediate = 'orbit://session/codex/intermediate'
  linkWork(db, session, task, 'manual')
  linkWork(db, session, group, 'agent')
  unlinkWork(db, session, group)
  transaction(db, () => {
    for (let i = 0; i < 1000; i++) {
      const unrelated = `orbit://task/unrelated-${i}`
      linkWork(db, replacement, unrelated, 'agent')
      if (i % 2 === 0) unlinkWork(db, replacement, unrelated)
    }
  })
  restart()

  const prepare = vi.spyOn(db, 'prepare')
  setNativeRef(db, run.id, 'intermediate')
  const index = prepare.mock.calls.findIndex(([sql]) => sql.includes('DELETE FROM linked_work'))
  expect(index).toBeGreaterThanOrEqual(0)
  const query = prepare.mock.calls[index][0]
  const remove = vi.spyOn(prepare.mock.results[index].value, 'all')
  prepare.mockRestore()

  setNativeRef(db, run.id, 'intermediate')
  expect(remove).not.toHaveBeenCalled()
  setNativeRef(db, run.id, 'replacement')
  expect(remove).toHaveBeenCalledExactlyOnceWith(intermediate, intermediate)
  expect(remove.mock.results[0].value).toHaveLength(2)
  expect(linkedWork(db, task)).toEqual([{ url: replacement, source: 'manual' }])
  expect(linkWork(db, replacement, group, 'agent')).toBe(false)

  const plan = db.prepare('EXPLAIN QUERY PLAN ' + query).all(intermediate, intermediate).map(row => String(row.detail))
  expect(plan.filter(step => step.includes('SEARCH linked_work'))).toEqual([
    expect.stringContaining('PRIMARY KEY (first_url=?)'),
    expect.stringMatching(/INDEX .* \(second_url=\?\)/),
  ])
  expect(plan.some(step => step.includes('SCAN'))).toBe(false)
})

it('adds the schema to an existing database and leaves existing objects intact', () => {
  db.exec(`
    DROP TABLE linked_work;
    DROP TABLE orbit_object_ids;
    INSERT INTO site_groups (id, label, created_at) VALUES ('original', 'Original label', 1);
  `)
  restart()
  const original = objectUrl(db, 'group', 'original')
  const site = objectUrl(db, 'site', 'site:original')
  expect(linkWork(db, original, site, 'manual')).toBe(true)
  db.exec("UPDATE site_groups SET label = 'Renamed' WHERE id = 'original'")
  expect(objectUrl(db, 'group', 'original')).toBe(original)
  expect(linkedWork(db, original)).toEqual([{ url: site, source: 'manual' }])
  expect(unlinkWork(db, original, site)).toBe(true)
  expect(db.prepare("SELECT label FROM site_groups WHERE id = 'original'").get()?.label).toBe('Renamed')
})

it('rejects malformed addresses, self-links, and invalid provenance', () => {
  for (const invalid of [
    'https://example.test/page',
    'orbit://unknown/example',
    'orbit://site/example?next=other',
    'orbit://task/example/',
    'orbit://task/%65xample',
    'orbit://session/unknown/example',
    null as unknown as string,
  ]) {
    expect(linkedWork(db, invalid)).toEqual([])
    expect(() => linkWork(db, task, invalid, 'manual')).toThrow('Invalid linked work address')
    expect(() => unlinkWork(db, invalid, task)).toThrow('Invalid linked work address')
  }
  expect(() => linkWork(db, task, 'ORBIT://task/example', 'manual')).toThrow('two distinct addresses')
  expect(() => unlinkWork(db, task, task)).toThrow('two distinct addresses')
  expect(() => linkWork(db, task, group, 'other' as LinkedWorkSource)).toThrow('Invalid linked work source')
  expect(db.prepare('SELECT count(*) AS count FROM linked_work').get()?.count).toBe(0)
})

it('round trips literal IDs and uses opaque IDs for all Sites and composite keys', () => {
  const kinds = ['task', 'agent', 'group', 'meeting', 'shift', 'reminder'] as const
  for (const kind of kinds) {
    const address = objectUrl(db, kind, 'simple-key_1')
    expect(address).toBe(`orbit://${kind}/simple-key_1`)
    expect(objectKey(db, address)).toBe('simple-key_1')
  }
  const site = objectUrl(db, 'site', 'simple-key_1')
  const groupAddress = objectUrl(db, 'group', 'sites:例-🌱')
  const providerUrl = 'https://example.test/private/path?name=fixture'
  const providerSite = objectUrl(db, 'site', providerUrl)
  expect(site).toMatch(/^orbit:\/\/site\/local_[a-f0-9-]+$/)
  expect(providerSite).toMatch(/^orbit:\/\/site\/local_[a-f0-9-]+$/)
  expect(objectKey(db, 'orbit://site/simple-key_1')).toBeNull()
  expect(objectKey(db, session)).toBeNull()
  restart()
  expect(objectUrl(db, 'site', 'simple-key_1')).toBe(site)
  expect(objectUrl(db, 'site', providerUrl)).toBe(providerSite)
  expect(objectKey(db, providerSite)).toBe(providerUrl)
  expect(objectKey(db, groupAddress)).toBe('sites:例-🌱')
  expect(objectKey(db, providerSite.replace('/site/', '/group/'))).toBeNull()
})

it('disambiguates a literal-looking local key from an already issued opaque ID', () => {
  const opaqueGroup = objectUrl(db, 'group', 'sites:original')
  const opaqueId = opaqueGroup.split('/').at(-1)!
  const secondGroup = objectUrl(db, 'group', opaqueId)
  expect(secondGroup).not.toBe(opaqueGroup)
  expect(objectKey(db, opaqueGroup)).toBe('sites:original')
  expect(objectKey(db, secondGroup)).toBe(opaqueId)
  expect(objectKey(db, 'orbit://group/local_00000000-0000-0000-0000-000000000000')).toBeNull()
  for (const invalid of ['', '   ', 'key\u0000tail', '\ud800', 42 as unknown as string]) {
    expect(() => objectUrl(db, 'site', invalid)).toThrow('Invalid local object key')
  }
  expect(() => objectUrl(db, 'session' as NonSessionKind, 'test')).toThrow('Invalid local object kind')
})

it('looks up each side of the object registry by its indexed identity after restart', () => {
  const key = 'fixture:site:target'
  const address = objectUrl(db, 'site', key)
  transaction(db, () => {
    for (let i = 0; i < 1000; i++) objectUrl(db, 'site', `fixture:site:unrelated-${i}`)
  })
  restart()

  const prepare = vi.spyOn(db, 'prepare')
  expect(objectKey(db, address)).toBe(key)
  expect(objectUrl(db, 'site', key)).toBe(address)
  expect(prepare).toHaveBeenCalledTimes(2)
  const [[reverseQuery], [forwardQuery]] = prepare.mock.calls
  const [reverseRead, forwardRead] = prepare.mock.results.map(({ value }) => vi.spyOn(value, 'get'))
  prepare.mockRestore()

  const id = address.split('/').at(-1)!
  expect(objectKey(db, address)).toBe(key)
  expect(objectUrl(db, 'site', key)).toBe(address)
  expect(reverseRead).toHaveBeenCalledExactlyOnceWith('site', id)
  expect(forwardRead).toHaveBeenCalledExactlyOnceWith('site', key)
  const reversePlan = db.prepare('EXPLAIN QUERY PLAN ' + reverseQuery).get('site', id)?.detail
  const forwardPlan = db.prepare('EXPLAIN QUERY PLAN ' + forwardQuery).get('site', key)?.detail
  expect(reversePlan).toMatch(/SEARCH orbit_object_ids USING PRIMARY KEY \(kind=\? AND id=\?\)/)
  expect(forwardPlan).toMatch(/SEARCH orbit_object_ids USING (?:COVERING )?INDEX .* \(kind=\? AND object_key=\?\)/)
})

it('keeps provider-independent project addresses scoped across rename, removal and a similar record', () => {
  const projects = new Map<string, string>()
  const projectKey = (account: string, id: string) => JSON.stringify(['fixture-adapter', account, id])
  const resolveProject = (url: string) => {
    const key = objectKey(db, url)
    return key === null ? undefined : projects.get(key)
  }

  const key = projectKey('fixture-account-a', 'roadmap')
  const otherKey = projectKey('fixture-account-b', 'roadmap')
  projects.set(key, 'Launch')
  projects.set(otherKey, 'Launch')
  const project = objectUrl(db, 'project', key)
  const otherProject = objectUrl(db, 'project', otherKey)
  expect(project).not.toBe(otherProject)
  expect(linkWork(db, session, project, 'manual')).toBe(true)
  projects.set(key, 'New label')
  restart()
  expect(objectUrl(db, 'project', key)).toBe(project)
  expect(resolveProject(project)).toBe('New label')
  projects.delete(key)
  expect(resolveProject(project)).toBeUndefined()
  expect(resolveProject(otherProject)).toBe('Launch')
  expect(linkedWork(db, session)).toEqual([{ url: project, source: 'manual' }])
  expect(linkedWork(db, otherProject)).toEqual([])
})

it('requires current read scope for both endpoints and current permission for the exact pair', () => {
  const readable = new Set([session])
  const approved = new Set<string>()
  const canLink = vi.fn((from: string, to: string) => approved.has(JSON.stringify([from, to])))
  const scope = { canRead: (url: string) => readable.has(url), canLink }
  const project = objectUrl(db, 'project', 'fixture:account:project')
  const pair = JSON.stringify([session, project])

  expect(linkReviewedWork(db, session, project, scope)).toBe(false)
  expect(canLink).not.toHaveBeenCalled()
  expect(linkedWork(db, session)).toEqual([])

  readable.add(project)
  expect(linkReviewedWork(db, session, project, scope)).toBe(false)
  expect(canLink).toHaveBeenCalledExactlyOnceWith(session, project)
  approved.add(pair)
  expect(linkReviewedWork(db, 'ORBIT://session/codex/example', project, scope)).toBe(true)
  expect(linkReviewedWork(db, session, project, scope)).toBe(false)
  expect(linkReviewedWork(db, project, session, scope)).toBe(false)
  expect(reviewedLinkedWork(db, project, scope)).toEqual([{ url: session, source: 'agent' }])

  readable.delete(project)
  expect(reviewedLinkedWork(db, session, scope)).toEqual([])
  expect(reviewedLinkedWork(db, project, scope)).toEqual([])
  expect(linkReviewedWork(db, session, project, scope)).toBe(false)

  readable.add(project)
  expect(unlinkWork(db, project, session)).toBe(true)
  approved.delete(pair)
  expect(linkReviewedWork(db, session, project, scope)).toBe(false)
  approved.add(pair)
  expect(linkReviewedWork(db, session, project, scope)).toBe(false)
  expect(reviewedLinkedWork(db, session, scope)).toEqual([])
})

it('seeks only active neighbors in both directions after restart', () => {
  transaction(db, () => {
    for (let i = 0; i < 1000; i++) {
      linkWork(db, `orbit://task/unrelated-${i}`, `orbit://agent/unrelated-${i}`, 'agent')
      const former = `orbit://task/former-${i}`
      linkWork(db, session, former, 'agent')
      unlinkWork(db, session, former)
    }
  })
  linkWork(db, session, task, 'manual')
  linkWork(db, session, group, 'agent')
  restart()

  const prepare = vi.spyOn(db, 'prepare')
  const links = [{ url: group, source: 'agent' }, { url: task, source: 'manual' }]
  // Denied anchors never query the relationships.
  expect(reviewedLinkedWork(db, session, { canRead: () => false })).toEqual([])
  expect(prepare).not.toHaveBeenCalled()

  expect(linkedWork(db, session)).toEqual(links)
  expect(prepare).toHaveBeenCalledTimes(1)
  const [[query]] = prepare.mock.calls
  const statement = prepare.mock.results[0].value
  prepare.mockRestore()
  const all = vi.spyOn(statement, 'all')
  const canRead = vi.fn(() => true)
  expect(reviewedLinkedWork(db, session, { canRead })).toEqual(links)
  expect(all).toHaveBeenCalledExactlyOnceWith(session, session)
  expect(canRead.mock.calls).toEqual([[session], [group], [task]])

  const plan = db.prepare('EXPLAIN QUERY PLAN ' + query).all(session, session).map(row => String(row.detail))
  expect(plan.filter(step => step.includes('SEARCH linked_work'))).toEqual([
    expect.stringContaining('idx_linked_work_first (first_url=?)'),
    expect.stringContaining('idx_linked_work_second (second_url=?)'),
  ])
  expect(plan.some(step => step.includes('SCAN') || step.includes('TEMP B-TREE'))).toBe(false)
})

it('browses work blocks without allocating any object IDs', () => {
  const before = db.prepare('SELECT count(*) AS n FROM orbit_object_ids').get()
  for (const key of ['plan-morning-2026-12-10', 'plan-focus-1796958000000', 'plan-wrap-2026-12-10']) {
    const url = objectUrl(db, 'meeting', key)
    expect(objectKey(db, url)).toBe(key)
    expect(linkedWork(db, url)).toEqual([])
  }
  expect(db.prepare('SELECT count(*) AS n FROM orbit_object_ids').get()).toEqual(before)
})
