// @vitest-environment node
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import { cancelMobileSearch } from '../../../src/main/mobile/explore'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { PLUGIN_CONTEXT } from '../../../src/shared/orbitContext'
import { messageMatches } from '../../../src/main/store/messageIndex'
import { expect, it, onTestFinished, vi } from 'vitest'
import { mobileHome, mobileSummary } from '../../../src/main/mobile/home'
import { appendEvent, createRun, setNativeRef, setRunDone } from '../../../src/main/store/runs'
import * as messages from '../../../src/main/mobile/message'
import { pilot } from './host'

interface Item {
  id: string
  title?: string
  role?: string
  text?: string
  kind?: string
  state?: string
  session?: string
  previewID?: string
  anchor?: string
  project?: string
  snippet?: string
  paths?: string[]
}

interface Wire {
  status: string
  explore?: string
  cards?: { session: string; title: string; parent?: string }[]
}

async function setup() {
  const h = await pilot()
  onTestFinished(h.dispose)
  const access = { interactive: true, active: true, hidden: false }
  const deps = { ...h.deps, claude: { currentRequest: () => undefined },
    interactive: () => access.interactive, providerShown: () => !access.hidden }
  const handle = mobileHome(deps, 'phone', () => access.active)
  const send = (raw: object) => handle('phone', raw) as Promise<Wire>
  const session = (await send({ action: 'read' })).cards![0]!.session
  const explore = (text: string, generation?: string, card = session) =>
    send({ action: 'explore', session: card, text, ...(generation === undefined ? {} : { generation }) })
  const searchRequest = (text: string, generation?: string, project?: string) =>
    send({ action: 'search', text, ...(generation === undefined ? {} : { generation }), ...(project ? { project } : {}) })
  const search = async (text: string, generation?: string, project?: string) => {
    for (let polls = 0; polls < 200; polls++) {
      const reply = await searchRequest(text, generation, project)
      if (reply.status !== 'ok') return reply
      const page = payload(reply)
      if (page.items.length || !page.next) return reply
      if (page.next === generation) await sleep(10)
      generation = page.next
    }
    throw new Error('Search did not finish')
  }
  function run(instruction: string, nativeRef: string, options?: Partial<Parameters<typeof createRun>[1]>) {
    return createRun(deps.db, { provider: 'claude', permissionProfile: 'auto', model: 'sonnet', effort: null, folder: h.root,
      status: 'idle', nativeRef, instruction, ...options })
  }
  const message = (text: string, run = h.runId) =>
    appendEvent(deps.db, run, { type: 'message', role: 'assistant', final: true, text })
  return { ...h, access, deps, handle, send, session, explore, search, searchRequest, run, message }
}

function payload(wire: Wire) {
  expect(wire.status).toBe('ok')
  expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThanOrEqual(64_000)
  return JSON.parse(wire.explore!) as {
    items: Item[]; next?: string; state?: string; preview?: { kind: string; content: string; truncated?: boolean }
  }
}

it('requires the authenticated Home peer, current eligibility and affirmative interactive access', async () => {
  const h = await setup()
  const raw = { action: 'explore', session: h.session, text: 'history' }
  expect(await h.handle('other phone', raw)).toEqual({ status: 'denied' })
  expect(await h.send({ ...raw, text: 'preview', project: '/private/secret' })).toEqual({ status: 'denied' })
  expect(await h.send({ ...raw, text: 'preview', generation: '/private/secret' })).toEqual({ status: 'stale' })
  expect(await h.send({ ...raw, session: h.runId })).toEqual({ status: 'unavailable' })
  expect(await h.send({ ...raw, action: 'search', text: 'failed' })).toEqual({ status: 'denied' })
  expect(await h.search('😺'.repeat(257))).toEqual({ status: 'denied' })
  const defaultAccess = mobileHome({ ...h.deps, interactive: undefined }, 'phone', () => true)
  expect(await defaultAccess('phone', raw)).toEqual({ status: 'locked' })

  let calls = 0
  const lockedBeforeSend = mobileHome({ ...h.deps, interactive: () => ++calls === 1 }, 'phone', () => true)
  expect(await lockedBeforeSend('phone', raw)).toEqual({ status: 'locked' })
  h.access.interactive = false
  expect(await h.send(raw)).toEqual({ status: 'locked' })
  expect(await h.search('failed')).toEqual({ status: 'locked' })
  expect(await h.send({ action: 'read', session: h.session })).toMatchObject({ status: 'ok' })
  h.access.interactive = true
  h.access.hidden = true
  expect(await h.send(raw)).toEqual({ status: 'unavailable' })
  expect(payload(await h.search('failed')).items).toEqual([])
  h.access.hidden = false
  setRunDone(h.deps.db, h.runId, true)
  expect(await h.send(raw)).toEqual({ status: 'unavailable' })
  h.access.active = false
  expect(await h.send(raw)).toEqual({ status: 'denied' })
})

it('pages entire recorded messages within the double-encoded wire budget, including UTF-8 and escaped text', async () => {
  const h = await setup()
  const huge = '🙂中\n"\t\\\u0001'.repeat(8000)
  h.message('first test line')
  for (let i = 0; i < 30; i++) h.message('Line ' + i)
  h.message(huge)
  let page = payload(await h.explore('history'))
  const rows = [...page.items]
  h.message('arrived after page one')
  let pages = 1
  while (page.next) {
    expect(++pages).toBeLessThan(30)
    page = payload(await h.explore('history', page.next))
    rows.unshift(...page.items)
  }
  expect(new Set(rows.map(row => row.id)).size).toBe(rows.length)
  expect(rows.map(row => row.text)).toContain('first test line')
  expect(rows.filter(row => row.id.split(':')[0] === rows.at(-1)!.id.split(':')[0]).map(row => row.text).join('')).toEqual(huge)
  expect(rows.map(row => row.text)).not.toContain('arrived after page one')
  expect(payload(await h.explore('history')).items.at(-1)?.text).toBe('arrived after page one')
  const oldPage = payload(await h.explore('history'))
  setNativeRef(h.deps.db, h.runId, 'replaced')
  expect(await h.explore('history', oldPage.next)).toEqual({ status: 'unavailable' })
  const replacement = (await h.send({ action: 'read' })).cards![0]!.session
  expect(await h.explore('history', oldPage.next, replacement)).toEqual({ status: 'stale' })
})

it('opens hits from older messages and off-board-page busy children with stable summary IDs', async () => {
  const h = await setup()
  const project = join(h.root, 'Orchard')
  const parent = h.run('Unique parent', 'parent', { folder: project })
  const child = h.run('Busy seedling', 'child', { folder: project, status: 'running', parentRef: 'claude:' + parent.nativeRef })
  h.message('Start with the café ledger.', child.id)
  for (let i = 0; i < 36; i++) h.message('Later child output ' + i, child.id)
  for (let i = 0; i < 42; i++) {
    const run = h.run('Orchard tree ' + i, 'tree' + i)
    h.message('For the orchard', run.id)
  }
  const secret = h.run('Hidden from Home', 'outside', { permissionProfile: 'full' })
  h.message('café ledger forbidden', secret.id)
  const hits = payload(await h.search('CAFÉ LEDGER')).items
  expect(hits).toHaveLength(1)
  expect(hits[0]).toMatchObject({ kind: 'message', state: 'working', title: 'Busy seedling', snippet: expect.stringContaining('café ledger') })
  const { session, anchor } = hits[0]!
  expect(payload(await h.explore('history', anchor, session)).items.at(-1)?.text).toBe('Start with the café ledger.')
  expect(payload(await h.explore('activity', undefined, session)).state).toBe('working')
  expect(await h.explore('history', anchor, h.session)).toEqual({ status: 'stale' })
  expect(await h.send({ action: 'read', session })).toMatchObject({ status: 'ok' })
  expect(mobileSummary(h.deps).find(card => card.session === session)).toEqual({ session, state: 'working' })
  expect(mobileSummary(h.deps)).toHaveLength(45)

  let page = payload(await h.search('orchard'))
  const projectHit = page.items.find(item => item.kind === 'project')!
  expect(projectHit).toMatchObject({ title: 'Orchard', project: expect.any(String) })
  const byProject = payload(await h.search('', undefined, projectHit.project)).items
  expect(byProject.map(item => item.title).sort()).toEqual(['Busy seedling', 'Unique parent'])
  expect(await h.search('', undefined, project)).toEqual({ status: 'unavailable' })
  const ids = page.items.map(item => item.id)
  const metadata = page.next!
  while (page.next) {
    page = payload(await h.search('orchard', page.next))
    ids.push(...page.items.map(item => item.id))
    expect(ids.length).toBeLessThan(100)
  }
  expect(ids).toHaveLength(87)
  expect(new Set(ids).size).toBe(ids.length)
  expect(await h.search('different', metadata)).toEqual({ status: 'stale' })
  setRunDone(h.deps.db, child.id, true)
  expect(await h.search('orchard', metadata)).toEqual({ status: 'stale' })
  expect(await h.explore('activity', undefined, session)).toEqual({ status: 'unavailable' })
})

it('refreshes a working child and finds a match on a later Home page', async () => {
  const h = await setup()
  const parent = h.run('Parent', 'parent')
  const child = h.run('Busy child', 'child', { status: 'running', parentRef: 'claude:' + parent.nativeRef })
  h.message('child marker', child.id)
  const { session } = payload(await h.search('child marker')).items[0]!
  expect(payload(await h.explore('activity', undefined, session))).toMatchObject({ state: 'working', items: [] })
  h.agent.emit(child.id, { type: 'thought', text: 'Checking generated output' })
  h.agent.emit(child.id, { type: 'tool.started', name: 'Edit', summary: 'raw arguments', paths: [join(h.root, 'src/app.ts')] })
  const recent = payload(await h.explore('activity', undefined, session))
  expect(recent.items).toMatchObject([{ title: 'Edit', paths: ['src/app.ts'] }, { title: 'Progress', text: 'Checking generated output' }])
  expect(JSON.stringify(recent)).not.toContain('raw arguments')
  const old = h.run('Off page needle', 'old')
  h.message('off page needle', old.id)
  for (let i = 0; i < 34; i++) h.run('Board filler ' + i, 'filler' + i, { status: 'running' })
  const badge = payload(await h.search('off page needle')).items.find(item => item.kind === 'session')!
  expect((await h.send({ action: 'read' })).cards!.map(card => card.session)).not.toContain(badge.session)
  expect(await h.send({ action: 'read', session: badge.session })).toMatchObject({ status: 'ok' })
})

it('previews recorded code, diffs and inline images and never follows file references', async () => {
  const h = await setup()
  const scope = join(h.root, 'work')
  mkdirSync(scope)
  const secret = join(h.root, 'secret.txt')
  writeFileSync(secret, 'outside symlink target')
  symlinkSync(secret, join(scope, 'linked.txt'))
  const run = h.run('Files session', 'files', { folder: scope })
  const other = h.run('Other session', 'other', { folder: scope })
  const session = payload(await h.search('Files session')).items[0]!.session
  const otherSession = payload(await h.search('Other session')).items[0]!.session
  appendEvent(h.deps.db, run.id, { type: 'files.written', paths: [join(scope, 'linked.txt'), secret, '../secret.txt', '/etc/passwd'] })
  const fence = '```'
  const diff = '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n'
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/q0cAAAAASUVORK5CYII='
  h.message(`File: ${secret}\n${fence}diff app.ts\n${diff}${fence}\n![small](data:image/png;base64,${png})\n![disk](file://${secret})\n${fence}ts source.ts\nconst ok = 1;\n${fence}`, run.id)
  h.message(`${fence}txt own.txt\nother session\n${fence}`, other.id)
  const previews = payload(await h.explore('files', undefined, session)).items
  expect(previews).toMatchObject([
    { kind: 'diff', title: 'app.ts' }, { kind: 'image', title: 'Embedded image' },
    { kind: 'code', title: 'source.ts' }, { kind: 'file', title: 'linked.txt' },
  ])
  expect(previews[3]!.previewID).toBeUndefined()
  const diffID = previews[0]!.previewID!
  expect(payload(await h.explore('preview', diffID, session)).preview?.content).toBe(diff)
  expect(payload(await h.explore('preview', previews[1]!.previewID!, session)).preview?.content).toBe(png)
  expect(await h.explore('preview', diffID, otherSession)).toEqual({ status: 'stale' })
  expect(await h.explore('preview', 'linked.txt', session)).toEqual({ status: 'stale' })
  const history = JSON.stringify(payload(await h.explore('history', undefined, session)))
  expect(history).not.toContain(secret)
  expect(history).not.toContain(png)
  expect(payload(await h.search('secret.txt')).items).toEqual([])
  const embedded = payload(await h.search('embedded image')).items
  expect(embedded).toMatchObject([{ session, snippet: expect.stringContaining('[Embedded image]') }])
  expect(JSON.stringify(embedded)).not.toContain(png)
})

it('moves past batches of unsupported file records and preserves all entries across a file page boundary', async () => {
  const h = await setup()
  h.message('```diff oldest.diff\n-first\n+second\n```')
  for (let i = 0; i < 27; i++) {
    appendEvent(h.deps.db, h.runId, { type: 'files.written', paths: ['/private/unrelated-' + i] })
  }
  for (let i = 0; i < 4; i++) {
    appendEvent(h.deps.db, h.runId, { type: 'files.written', paths: Array.from({ length: 16 }, (_, j) => `src/${i}-${j}.ts`) })
  }
  let page = payload(await h.explore('files'))
  const names = page.items.map(file => file.title)
  let pages = 1
  while (page.next) {
    expect(++pages).toBeLessThan(12)
    page = payload(await h.explore('files', page.next))
    names.push(...page.items.map(file => file.title))
  }
  expect(names).toHaveLength(65)
  expect(new Set(names).size).toBe(65)
  expect(names.at(-1)).toBe('oldest.diff')
})

it('continues through sparse indexed batches and only reports no matches at the end of history', async () => {
  const h = await setup()
  const excluded = h.run('Outside Home', 'outside-history', { permissionProfile: 'full' })
  h.message('one RARE-NEEDLE in older history')
  h.message('rare-needle and excluded-only', excluded.id)
  const insert = h.deps.db.prepare("INSERT INTO events(run_id, seq, type, payload, at) VALUES(?, ?, ?, ?, 0)")
  h.deps.db.exec('BEGIN')
  for (let i = 0; i < 2250; i++) {
    const text = i === 0 ? 'a second rare-needle farther along' : 'filler 🙂'
    insert.run(h.runId, 10_000 + i, 'message', JSON.stringify({ role: 'assistant', text }))
  }
  h.deps.db.exec('COMMIT')
  const submissions = vi.spyOn(Worker.prototype, 'postMessage')
  onTestFinished(() => submissions.mockRestore())
  const query = 'rare-needle'
  const initial = payload(await h.searchRequest(query))
  expect(initial).toMatchObject({ items: [], next: expect.any(String) })
  expect(await h.send({ action: 'read' })).toMatchObject({ status: 'ok' })
  let next = initial.next
  const cursors = new Set<string>()
  const hits: Item[] = []
  for (let polls = 0; next && polls < 200; polls++) {
    cursors.add(next)
    const page = payload(await h.searchRequest(query, next))
    hits.push(...page.items)
    if (page.next === next) await sleep(10)
    next = page.next
  }
  expect(next).toBeUndefined()
  expect(cursors.size).toBeGreaterThanOrEqual(3)
  const jobs = submissions.mock.calls.map(([job]) => job).filter(job => job?.query === query)
  expect(jobs).toHaveLength(3)
  expect(jobs.filter(job => job.runs)).toHaveLength(1)
  expect(new Set(jobs.map(job => job.stopped))).toHaveLength(1)
  expect(hits.map(item => item.snippet)).toEqual(['a second rare-needle farther along', 'one RARE-NEEDLE in older history'])
  expect(payload(await h.search('excluded-only'))).toEqual({ items: [] })
  expect(Atomics.load(jobs[0].stopped as Int32Array, 0)).toBe(1)
  expect(payload(await h.search('not-in-the-archive'))).toEqual({ items: [] })
})

it('retires in-flight history work on a new title query and on disconnect', async () => {
  const h = await setup()
  const submissions = vi.spyOn(Worker.prototype, 'postMessage')
  onTestFinished(() => submissions.mockRestore())
  h.message('needle in conversation')
  h.run('title only', 'title-record')
  const first = payload(await h.searchRequest('in conversation'))
  const stopped = () => submissions.mock.calls.at(-1)![0].stopped as Int32Array
  const prior = stopped()
  expect(Atomics.load(prior, 0)).toBe(0)
  expect(payload(await h.search('title only')).items[0]?.kind).toBe('session')
  expect(Atomics.load(prior, 0)).toBe(1)
  expect(payload(await h.search('in conversation', first.next)).items[0]?.snippet).toContain('needle')
  expect(stopped()).not.toBe(prior)
  cancelMobileSearch(h.deps.db)
  expect(Atomics.load(stopped(), 0)).toBe(1)
})

it('rechecks access on continuations and searches the end of a large recorded message', async () => {
  const h = await setup()
  h.message('x'.repeat(2_005_000) + ' café-at-the-end')
  const initial = payload(await h.searchRequest('café-at-the-end'))
  expect(initial).toMatchObject({ items: [], next: expect.any(String) })
  h.access.interactive = false
  expect(await h.searchRequest('café-at-the-end', initial.next)).toEqual({ status: 'locked' })
  h.access.interactive = true
  const page = payload(await h.search('café-at-the-end', initial.next))
  expect(page.items).toHaveLength(1)
  const hit = page.items[0]!
  expect(hit.snippet).toContain('café-at-the-end')
  expect(payload(await h.explore('history', hit.anchor, h.session)).items.at(-1)?.text).toContain('café-at-the-end')
  h.access.active = false
  expect(await h.searchRequest('café-at-the-end', initial.next)).toEqual({ status: 'denied' })
})

it('selects the authored prompt before clipping, matching and resolving History anchors', async () => {
  const h = await setup()
  const db = h.deps.db
  const authored = 'I am quoting ' + PLUGIN_CONTEXT + 'Café 🐝 blossom'
  const secret = 'orchardreference'
  const run = h.run(authored, 'plugin')
  const message = { type: 'message', role: 'user', final: true, requiresFreshInputs: true } as const
  appendEvent(db, run.id, { ...message, text: authored + PLUGIN_CONTEXT + secret.repeat(500),
    images: [{ mediaType: 'text/plain', name: 'note.txt', path: '/example/note.txt' }] })
  appendEvent(db, run.id, { ...message, text: 'enriched ' + secret, composerRequest: 'Second question' })
  h.message('Answer with ' + PLUGIN_CONTEXT, run.id)
  const session = (await h.send({ action: 'read' })).cards!.find(card => card.session.startsWith(run.id + ':'))!.session
  const thread = await h.send({ action: 'read', session })
  expect(thread).toMatchObject({ messages: [authored, 'Second question', 'Answer with ' + PLUGIN_CONTEXT],
    details: [{ files: ['note.txt'] }, null, expect.anything()] })
  const history = payload(await h.explore('history', undefined, session))
  expect(history.items.map(item => item.text)).toEqual([authored, 'Second question', 'Answer with ' + PLUGIN_CONTEXT])
  expect(payload(await h.search(secret)).items).toEqual([])
  expect((await messageMatches(db, [secret], 20)).matches.size).toBe(0)
  const titles = payload(await h.search('Café 🐝'))
  const page = titles.items.some(item => item.kind === 'message') ? titles : payload(await h.search('Café 🐝', titles.next))
  const hit = page.items.find(item => item.kind === 'message')!
  expect(hit.snippet).toContain('Café 🐝')
  expect(payload(await h.explore('history', hit.anchor, session)).items.at(-1)?.text).toBe(authored)
  expect((await messageMatches(db, ['blossom'], 20)).matches.get(run.id)?.()?.snippet).toContain('Café 🐝')
})

it('reuses clipped messages and validates only the exact transcript on a live grant', async () => {
  const h = await setup()
  let revision = 0
  const open = () => mobileHome({ ...h.deps, controlRevision: () => revision }, 'phone', () => true)
  const handle = open()
  const read = { action: 'read', session: h.session, trackTranscript: true }
  for (let i = 0; i < 12; i++) h.message('Repeated answer')
  const decode = vi.spyOn(messages, 'mobileText')
  onTestFinished(() => { decode.mockRestore() })
  const first = await handle('phone', read) as { status: string; transcriptDigest: string; messageKeys: string[] }
  expect(new Set(first.messageKeys).size).toBe(12)
  expect(decode).toHaveBeenCalledTimes(12)
  const next = { ...read, transcriptDigest: first.transcriptDigest }
  for (let i = 0; i < 10; i++) {
    const response = await handle('phone', next)
    expect(response).toMatchObject({ status: 'ok', transcriptUnchanged: true, transcriptDigest: first.transcriptDigest })
    for (const key of ['messages', 'roles', 'details', 'messageKeys']) expect(response).not.toHaveProperty(key)
  }
  expect(await handle('phone', read)).toEqual(first)
  expect(decode).toHaveBeenCalledTimes(12)
  h.message('Repeated answer')
  const updated = await handle('phone', next) as typeof first
  expect(updated.transcriptDigest).not.toBe(first.transcriptDigest)
  expect(updated.messageKeys.slice(0, -1)).toEqual(first.messageKeys.slice(1))
  expect(decode).toHaveBeenCalledTimes(13)
  revision++
  const check = { ...read, transcriptDigest: updated.transcriptDigest }
  expect(await handle('phone', check)).toHaveProperty('messages')
  expect(decode).toHaveBeenCalledTimes(25)
  expect(await open()('phone', check)).toHaveProperty('messages')
  for (let i = 0; i < 14; i++) h.message('🐝\u0001"'.repeat(4000))
  const large = await handle('phone', read)
  expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThanOrEqual(64_000)
  expect(large).toEqual(await open()('phone', read).then(page => ({ ...page,
    transcriptDigest: (large as typeof first).transcriptDigest })))
})
