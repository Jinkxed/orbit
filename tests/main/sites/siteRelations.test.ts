// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { chatgptSitesReader, type ChatgptSite } from '../../../src/main/sites/chatgptSites'
import { sitesHub } from '../../../src/main/sites/index'
import { linkedSiteTitle, siteRelations } from '../../../src/main/sites/siteRelations'
import { recordArtifacts } from '../../../src/main/store/claudeArtifacts'
import { openDb } from '../../../src/main/store/db'
import { upsertExternalSession } from '../../../src/main/store/external'
import { objectKey, objectUrl } from '../../../src/main/store/linkedWork'
import { createRun } from '../../../src/main/store/runs'
import { transaction } from '../../../src/main/store/sqlite'
import { noArtifactFinds } from '../../../src/main/tickets/claudeArtifacts'

const artifact = 'https://claude.ai/artifact/example'
const first = 'orbit://session/claude/first'
const second = 'orbit://session/claude/second'
let db: DatabaseSync

beforeEach(() => { db = openDb(':memory:') })
afterEach(() => db.close())

function addSession(nativeRef: string, provider: 'claude' | 'codex' = 'claude') {
  upsertExternalSession(db, { provider, nativeRef, title: nativeRef, folder: '/fixtures', firstMessage: '', lastActivityAt: 1 })
}

function publish(url: string, by: string | null, at = 1) {
  recordArtifacts(db, { ...noArtifactFinds(), published: [{ url, by, at, title: 'Fixture' }] })
}

const address = (url: string) => objectUrl(db, 'site', `claude-artifacts:${url}`)

it('issues addresses only for matching live artifacts, then reuses them on a read-only database', () => {
  addSession('first')
  publish(artifact, 'first')
  publish(artifact + '-unregistered', 'first')
  publish(artifact + '-unrelated', 'other')
  publish(artifact + '-deleted', 'first')
  recordArtifacts(db, { ...noArtifactFinds(), deleted: [{ url: artifact + '-deleted', at: 2 }] })
  const site = address(artifact)

  const links = siteRelations(db, '  ORBIT://session/claude/first  ')
  expect(links).toEqual([
    { url: site, label: 'Published' },
    { url: expect.stringMatching(/^orbit:\/\/site\/local_/), label: 'Published' },
  ])
  expect(objectKey(db, links[1]!.url)).toBe(`claude-artifacts:${artifact}-unregistered`)
  expect(db.prepare('SELECT count(*) AS count FROM orbit_object_ids').get()?.count).toBe(2)

  db.exec('PRAGMA query_only = ON')
  expect(address(artifact + '-unregistered')).toBe(links[1]!.url)
  expect(siteRelations(db, first)).toEqual(links)
  for (const link of links) expect(siteRelations(db, link.url)).toEqual([{ url: first, label: 'Published by' }])
})

it('switches publisher on republish and hides deleted artifacts and dismissed sessions in both directions', () => {
  addSession('first')
  addSession('second')
  publish(artifact, 'first')
  const site = address(artifact)

  recordArtifacts(db, { ...noArtifactFinds(), deleted: [{ url: artifact, at: 1 }] })
  expect(siteRelations(db, first)).toEqual([])
  expect(siteRelations(db, site)).toEqual([])

  publish(artifact, 'second', 2)
  expect(siteRelations(db, first)).toEqual([])
  expect(siteRelations(db, second)).toEqual([{ url: site, label: 'Published' }])
  expect(siteRelations(db, site)).toEqual([{ url: second, label: 'Published by' }])

  db.prepare("UPDATE external_sessions SET state = 'dismissed' WHERE native_ref = ?").run('second')
  expect(siteRelations(db, second)).toEqual([])
  expect(siteRelations(db, site)).toEqual([])
})

it('resolves a publisher through its run after filing and hides it when the run is gone', () => {
  addSession('first')
  publish(artifact, 'first')
  const site = address(artifact)
  const run = createRun(db, {
    provider: 'claude', nativeRef: 'first', instruction: 'Fixture', model: 'fixture',
    effort: null, permissionProfile: 'auto', folder: '/fixtures',
  })
  db.prepare("UPDATE external_sessions SET state = 'filed', run_id = ? WHERE native_ref = ?").run(run.id, 'first')
  expect(siteRelations(db, first)).toEqual([{ url: site, label: 'Published' }])
  expect(siteRelations(db, site)).toEqual([{ url: first, label: 'Published by' }])

  db.prepare('DELETE FROM external_sessions WHERE run_id = ?').run(run.id)
  db.prepare('DELETE FROM runs WHERE id = ?').run(run.id)
  expect(siteRelations(db, first)).toEqual([])
  expect(siteRelations(db, site)).toEqual([])
})

it('ignores sites only read, unknown publishers, missing objects, and unverified sources', () => {
  addSession('first')
  const readOnly = artifact + '-read'
  recordArtifacts(db, { ...noArtifactFinds(), titles: [{ url: readOnly, title: 'Only read', at: 1 }] })
  publish(artifact, 'missing')
  publish(artifact + '-anonymous', null)
  for (const url of [
    address(readOnly),
    address(artifact),
    address(artifact + '-anonymous'),
    address(artifact + '-missing'),
    objectUrl(db, 'site', 'chatgpt-sites:fixture'),
    objectUrl(db, 'site', 'mcp-server:fixture:site'),
    'orbit://site/local_00000000-0000-0000-0000-000000000000',
    'orbit://session/codex/first',
    'orbit://session/claude/first?invalid',
    first,
  ]) expect(siteRelations(db, url)).toEqual([])
})

it('uses a bounded number of indexed reads in both directions', () => {
  addSession('first')
  publish(artifact, 'first')
  const site = address(artifact)
  transaction(db, () => {
    const insert = db.prepare('INSERT INTO claude_artifacts (url, session_id, published_at, deleted_at) VALUES (?, ?, 1, ?)')
    for (let i = 0; i < 500; i++) {
      insert.run(`${artifact}-unrelated-${i}`, 'other', null)
      insert.run(`${artifact}-deleted-${i}`, 'first', 2)
    }
  })

  const prepare = vi.spyOn(db, 'prepare')
  expect(siteRelations(db, first)).toHaveLength(1)
  expect(siteRelations(db, site)).toHaveLength(1)
  expect(prepare).toHaveBeenCalledTimes(4)
  const [[sessionSql], [sitesSql], [addressSql], [publisherSql]] = prepare.mock.calls
  const [sessionRead, sitesRead, addressRead, publisherRead] = prepare.mock.results.map(({ value }, i) =>
    i === 1 ? vi.spyOn(value, 'all') : vi.spyOn(value, 'get'))
  prepare.mockRestore()

  expect(siteRelations(db, first)).toEqual([{ url: site, label: 'Published' }])
  expect(siteRelations(db, site)).toEqual([{ url: first, label: 'Published by' }])
  expect(sessionRead).toHaveBeenCalledTimes(2)
  expect(sitesRead).toHaveBeenCalledExactlyOnceWith('first')
  expect(addressRead).toHaveBeenCalledExactlyOnceWith('site', site.split('/').at(-1))
  expect(publisherRead).toHaveBeenCalledExactlyOnceWith(artifact)

  const plans = [
    [sessionSql, 'claude', 'first', 'claude', 'first'],
    [sitesSql, 'first'],
    [addressSql, 'site', site.split('/').at(-1)!],
    [publisherSql, artifact],
  ].map(([sql, ...args]) => db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => String(row.detail)).join('\n'))
  expect(plans[0]).toMatch(/SEARCH runs .*idx_runs_native_ref/)
  expect(plans[0]).toMatch(/SEARCH external_sessions .*/)
  expect(plans[1]).toMatch(/SEARCH artifact USING INDEX idx_claude_artifacts_live_session \(session_id=\?\)/)
  expect(plans[1]).toMatch(/SEARCH address USING .*INDEX .* \(kind=\? AND object_key=\?\)/)
  expect(plans[2]).toMatch(/SEARCH orbit_object_ids USING PRIMARY KEY \(kind=\? AND id=\?\)/)
  expect(plans[3]).toMatch(/SEARCH claude_artifacts USING INDEX .* \(url=\?\)/)
  expect(plans.join('\n')).not.toMatch(/SCAN|TEMP B-TREE/)
})

const editor = 'orbit://session/codex/editor'
const nextEditor = 'orbit://session/codex/next-editor'
function chatgptSite(id: string, threadId: string | null): ChatgptSite {
  return { id, threadId, title: 'Fixture', url: `https://${id}.chatgpt.site/`, updatedAt: null }
}

it('looks up ChatGPT edit links by key without visiting unrelated records, listing sites, or fetching', async () => {
  addSession('editor', 'codex')
  const site = chatgptSite('guide', 'editor')
  const visit = vi.fn(() => 'other')
  const unrelated = Array.from({ length: 500 }, (_, i) => ({
    ...chatgptSite(`unrelated-${i}`, null),
    get threadId() { return visit() },
  }))
  const fetch = vi.fn(async () => [site, ...unrelated])
  const sessionOf = vi.fn(() => null)
  const reader = chatgptSitesReader({ codexBinary: async () => '/fixture/codex', sessionOf, fetch })
  const read = vi.spyOn(reader, 'read')
  const hub = sitesHub([reader], { onChange: vi.fn() })
  expect(siteRelations(db, editor, hub)).toEqual([])
  expect(fetch).not.toHaveBeenCalled()

  await hub.refresh(true)
  expect(visit).toHaveBeenCalled()
  visit.mockClear()
  const siteKeys = vi.spyOn(hub.chatgptEdits!, 'siteKeys')
  const threadOf = vi.spyOn(hub.chatgptEdits!, 'threadOf')
  expect(linkedSiteTitle(db, 'chatgpt-sites:guide', hub)).toBe(site.title)
  const links = siteRelations(db, editor, hub)
  expect(links).toEqual([{ url: expect.stringMatching(/^orbit:\/\/site\/local_/), label: 'Edited' }])
  const url = links[0]!.url
  db.exec('PRAGMA query_only = ON')
  expect(objectUrl(db, 'site', 'chatgpt-sites:guide')).toBe(url)
  expect(siteRelations(db, url, hub)).toEqual([{ url: editor, label: 'Last edited by' }])
  expect(siteRelations(db, editor, hub)).toEqual(links)
  expect(siteKeys.mock.calls).toEqual([['editor'], ['editor']])
  expect(threadOf).toHaveBeenCalledExactlyOnceWith('chatgpt-sites:guide')
  expect(visit).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  expect(sessionOf).not.toHaveBeenCalled()
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(db.prepare('SELECT count(*) AS count FROM orbit_object_ids').get()?.count).toBe(1)
})

it('moves ChatGPT links on an edit and hides absent sites, failed results, and missing sessions', async () => {
  addSession('editor', 'codex')
  addSession('next-editor', 'codex')
  const fetch = vi.fn()
    .mockResolvedValueOnce([chatgptSite('guide', 'editor')])
    .mockResolvedValueOnce([chatgptSite('guide', 'next-editor')])
    .mockRejectedValueOnce(new Error('Access removed'))
    .mockResolvedValueOnce([chatgptSite('guide', 'unknown')])
    .mockResolvedValueOnce([chatgptSite('guide', 'editor')])
    .mockResolvedValueOnce([])
  const hub = sitesHub([chatgptSitesReader({ codexBinary: async () => '/fixture/codex', sessionOf: () => null, fetch })], { onChange: vi.fn() })
  const url = objectUrl(db, 'site', 'chatgpt-sites:guide')
  await hub.refresh(true)
  expect(siteRelations(db, editor, hub)).toEqual([{ url, label: 'Edited' }])
  expect(siteRelations(db, url, hub)).toEqual([{ url: editor, label: 'Last edited by' }])

  await hub.refresh(true)
  expect(siteRelations(db, editor, hub)).toEqual([])
  expect(siteRelations(db, url, hub)).toEqual([{ url: nextEditor, label: 'Last edited by' }])

  await hub.refresh(true)
  expect(siteRelations(db, nextEditor, hub)).toEqual([])
  expect(siteRelations(db, url, hub)).toEqual([])

  await hub.refresh(true)
  expect(siteRelations(db, 'orbit://session/codex/unknown', hub)).toEqual([])
  expect(siteRelations(db, url, hub)).toEqual([])

  await hub.refresh(true)
  expect(siteRelations(db, url, hub)).toEqual([{ url: editor, label: 'Last edited by' }])

  await hub.refresh(true)
  expect(siteRelations(db, editor, hub)).toEqual([])
  expect(siteRelations(db, url, hub)).toEqual([])
  expect(fetch).toHaveBeenCalledTimes(6)
})

it('invalidates titles and edit relationships across an account change, including a late fetch', async () => {
  addSession('editor', 'codex')
  const value = [chatgptSite('guide', 'editor')]
  let release!: (rows: ChatgptSite[]) => void
  const pending = new Promise<ChatgptSite[]>(resolve => { release = resolve })
  const save = vi.fn()
  const fetch = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce([])
  const hub = sitesHub([chatgptSitesReader({
    codexBinary: async () => '/fixture/codex', sessionOf: () => null,
    store: { load: () => ({ value, fetchedAt: Date.now() }), save }, fetch,
  })], { onChange: vi.fn() })
  expect((await hub.lastList()).sites).toHaveLength(1)
  const late = hub.refresh(true)
  await Promise.resolve()
  hub.codexAccountChanged!()
  release(value)
  await late
  expect(save).toHaveBeenCalledExactlyOnceWith({ value: [], fetchedAt: null })
  expect((await hub.lastList()).sites).toEqual([])
  expect(linkedSiteTitle(db, 'chatgpt-sites:guide', hub)).toBeNull()
  expect(siteRelations(db, editor, hub)).toEqual([])
  await hub.refresh()
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('retains offline titles but verifies editor relationships on this launch even for a recent saved copy', async () => {
  addSession('editor', 'codex')
  const value = [chatgptSite('guide', 'editor')]
  const fetch = vi.fn(async () => value)
  const makeHub = (fetchedAt: number | null, onChange = vi.fn()) => sitesHub([chatgptSitesReader({
    codexBinary: async () => '/fixture/codex',
    sessionOf: () => null,
    store: { load: () => ({ fetchedAt, value }), save: vi.fn() },
    fetch,
  })], { onChange })
  const url = objectUrl(db, 'site', 'chatgpt-sites:guide')
  const current = makeHub(Date.now())
  expect(siteRelations(db, url, current)).toEqual([])
  expect(siteRelations(db, editor, current)).toEqual([])
  expect(linkedSiteTitle(db, 'chatgpt-sites:guide', current)).toBe('Fixture')
  expect(fetch).not.toHaveBeenCalled()
  await current.refresh(true)
  expect(fetch).toHaveBeenCalledTimes(1)
  fetch.mockClear()
  expect(siteRelations(db, url, current)).toEqual([{ url: editor, label: 'Last edited by' }])

  const onChange = vi.fn()
  const stale = makeHub(null, onChange)
  expect(linkedSiteTitle(db, 'chatgpt-sites:guide', stale)).toBe('Fixture')
  expect(siteRelations(db, editor, stale)).toEqual([])
  expect(siteRelations(db, url, stale)).toEqual([])
  expect(fetch).not.toHaveBeenCalled()
  await stale.refresh(true)
  expect(onChange).toHaveBeenCalledTimes(1)
  expect(siteRelations(db, editor, stale)).toEqual([{ url, label: 'Edited' }])
})
