// @vitest-environment node
import { StatementSync } from 'node:sqlite'
import { mkdir, readFile, rename } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { deferred } from '../../deferred'
import * as fileBoundary from '../../../src/shared/attachments'
import * as atomic from '../../../src/main/fsAtomic'
import * as tickets from '../../../src/main/store/tickets'
import * as reviews from '../../../src/main/managedRequests'
import { trackOrbitSession } from '../../../src/main/store/external'
import { setSetting } from '../../../src/main/store/settings'
import { APPEARANCE_KEY, mobileColors, WINDOW_GROUND_KEY } from '../../../src/shared/themes'
import { threadTickets } from '../../../src/main/mobile/tickets'
import { mobileAlerts } from '../../../src/main/mobile/alerts'
import { boardProjection } from '../../../src/main/boardProjection'
import { boardRows } from '../../../src/main/outside/file'
import { mobileHome, mobileSummary } from '../../../src/main/mobile/home'
import * as explore from '../../../src/main/mobile/explore'
import * as sessions from '../../../src/main/sessions'
import * as sharedBoard from '../../../src/shared/board'
import { boardLayout, makeGroup, setPinned, ungroup } from '../../../src/main/store/board'
import { transaction } from '../../../src/main/store/db'
import { createTodo, setSessionDone } from '../../../src/main/store/todos'
import { appendEvent, createRun, getRun, listBoardRuns, markOutputSeen, runDoneMark, setManagedResult, setNativeRef, setRunDone, setRunModel, setRunStatus, setWaitsOnYou } from '../../../src/main/store/runs'
import { renameInOrbit } from '../../../src/main/store/sessionTitles'
import { choiceForModel, listedModels } from '../../../src/shared/models'
import { arrangeBoard, boardFamilies, childPinKey, groupCardKey, sessionRefKey } from '../../../src/shared/board'
import { PREVIOUS_MS, RECENT_MS } from '../../../src/shared/outside'
import { pinnedTabs } from '../../../src/renderer/tabs/pinnedTabs'
import type { CliProvider } from '../../../src/shared/types'
import { pilot } from './host'

type Board = {
  theme: { id: string }
  status: string
  models: { id: string; effort: string }[]
  projects: { id: string; label: string }[]
  cards: {
    session: string
    title: string
    section: string
    pinned: boolean
    completion?: { generation: string; done: boolean; family?: { generation: string; sideCount: number } }
    pin?: { generation: string; pinned: boolean; group?: string }
    group?: string
    parent?: string
    parentTitle?: string
    sideSession?: boolean
    differentFolder?: boolean
    provider?: CliProvider | 'openrouter'
    startedByManagedAgent?: true
    priorityRequest?: boolean
    unseen?: boolean
    workingSince?: number
  }[]
  revision: string
  boardDigest?: string
  prefixDigest?: string
  prefixUnchanged?: boolean
  prefixMore?: boolean
  more: boolean
}

async function setup(provider: CliProvider = 'claude') {
  const h = await pilot()
  onTestFinished(h.dispose)
  let active = true
  let interactive = false
  let controlRevision = 0
  const boardChanged = vi.fn()
  const hidden = new Set<string>()
  const model = listedModels(provider, {}).find(m => !m.route)!
  const deps = { ...h.deps, claude: { currentRequest: () => undefined }, providerShown: (p: string) => !hidden.has(p),
    startingChoice: () => choiceForModel(model.id, false, undefined, provider),
    interactive: () => interactive, controlRevision: () => controlRevision, boardChanged }
  const connect = () => mobileHome(deps, 'phone', () => active)
  const handle = connect()
  const send = (value: object) => handle('phone', value)
  const board = async () => await send({ action: 'read' }) as Board
  const page = await board()
  const start = { action: 'start', project: page.projects[0]!.id, text: 'Start a test', revision: page.revision,
    model: page.models[0]!.id, effort: page.models[0]!.effort, id: 'first' }
  return { ...h, deps, start, hidden, connect, handle, send, board, page, revoke: () => { active = false },
    controls: (enabled: boolean) => { interactive = enabled; controlRevision++ }, boardChanged }
}

it('shares only verified linked issue IDs and states with each card and thread, rereading just changed sessions', async () => {
  const h = await setup()
  const { db } = h.deps
  const parent = getRun(db, h.runId)!
  const child = await h.deps.supervisor.startRun('codex', { text: 'Review', images: [] }, {
    folder: h.root, parentRef: sessionRefKey(parent.provider, parent.nativeRef!),
  })
  const projection = boardProjection(db, () => ({}))
  const home = mobileHome({ ...h.deps, displayBoard: projection }, 'phone', () => true)
  const read = async () => await home('phone', { action: 'read', trackBoard: true }) as Board
  const load = vi.spyOn(tickets, 'ticketsBySession')
  onTestFinished(() => { load.mockRestore() })
  const before = await read()
  expect(load).toHaveBeenCalledTimes(1)
  expect(before.cards).toHaveLength(2)
  const issue = (id: string, url: string | null = `https://linear.app/sample/issue/${id}/private-title?extra=secret`) => ({
    at: 1, createdAt: 1, ticket: { id, url, title: 'Private title', description: 'Private details',
      status: 'Done', statusType: null, updatedAt: null },
  })
  tickets.recordTickets(db, child.provider, child.nativeRef!, {
    created: [issue('APP-1'), issue('APP-2'), issue('APP-3', null), issue('APP-4', 'https://linear.app/sample/issue/APP-40'),
      issue('APP-5', 'https://other.example/sample/issue/APP-5')],
    seen: [issue('APP-6')],
  }, 1)
  projection.changed({ kind: 'sessions', runIds: [child.id] })
  const after = await read()
  expect(after.boardDigest).not.toBe(before.boardDigest)
  const side = after.cards.find(card => card.parent)!
  const items = ['APP-1', 'APP-2'].map(id => ({ id, workspace: 'sample', state: 'completed' }))
  const expected = { items, total: 2, done: 2, working: false }
  expect(side).toHaveProperty('tickets', expected)
  expect(after.cards.find(card => !card.parent)).not.toHaveProperty('tickets', expect.anything())
  expect(await home('phone', { action: 'read', session: side.session })).toHaveProperty('tickets', expected)
  projection.changed({ kind: 'sessions', runIds: [], heartbeatIds: [child.id] })
  expect(await read()).toEqual(after)
  expect(await home('phone', { action: 'read', session: side.session })).toHaveProperty('tickets', expected)
  expect(load).toHaveBeenCalledTimes(2)
  expect(load).toHaveBeenLastCalledWith(db, [{ provider: child.provider, nativeRef: child.nativeRef }])

  tickets.applyTicketStates(db, ['APP-1'], [{ id: 'APP-1', status: 'Done', statusType: 'started' }], 2)
  projection.changed({ kind: 'sessions', runIds: [child.id] })
  const refreshed = await read()
  expect(refreshed.boardDigest).not.toBe(after.boardDigest)
  expect(refreshed.cards.find(card => card.parent)).toHaveProperty('tickets.items.0.state', 'started')
  expect(await h.board()).toHaveProperty('cards', refreshed.cards)
})

it('keeps the conversation badge when only the exact message framing leaves room', async () => {
  const h = await setup()
  const { db } = h.deps
  const run = getRun(db, h.runId)!
  tickets.recordTickets(db, run.provider, run.nativeRef!, {
    created: [{ at: 1, createdAt: 1, ticket: { id: 'APP-1', url: 'https://linear.app/sample/issue/APP-1',
      title: 'Example', status: null, statusType: null, updatedAt: null, description: null } }], seen: [],
  }, 1)
  const badge = threadTickets(db, run, {}, 64_000)
  expect(badge?.items[0]?.id).toBe('APP-1')
  const space = 64_000 - Buffer.byteLength(JSON.stringify({ messages: [''], tickets: badge }))
  const page = { messages: ['x'.repeat(space)] }
  expect(threadTickets(db, run, page, 30)).toEqual(badge)
  expect(threadTickets(db, run, { messages: ['x'.repeat(space + 1)] }, 30)).toBeUndefined()
})

it('keeps the full progress count for bulk ticket creation without crowding out messages', async () => {
  const h = await setup()
  const { db } = h.deps
  const run = getRun(db, h.runId)!
  const created = Array.from({ length: 200 }, (_, i) => ({
    at: 1, createdAt: i, ticket: { id: `APP-${i}`, url: `https://linear.app/sample/issue/APP-${i}`,
      title: 'Example', status: i === 198 ? 'In Progress' : i % 2 ? 'Done' : 'Todo', statusType: null, updatedAt: null, description: null },
  }))
  for (let i = 0; i < 4; i++) appendEvent(db, run.id, { type: 'message', role: 'user', text: '界'.repeat(4800), final: true })
  const before = await h.send({ action: 'read', session: h.page.cards[0]!.session }) as { status: string; messages: string[] }
  tickets.recordTickets(db, run.provider, run.nativeRef!, { created, seen: [] }, 1)
  const page = await h.send({ action: 'read', session: h.page.cards[0]!.session }) as {
    status: string; tickets: { total: number; done: number; items: unknown[] }; messages: string[]
  }
  expect(page.tickets).toMatchObject({ total: 200, done: 100, working: true })
  expect(page.tickets.items.length).toBeLessThan(200)
  expect(page.tickets.items[0]).toMatchObject({ id: 'APP-0' })
  expect(page.messages).toEqual(before.messages)
  expect(page.messages.length).toBeGreaterThanOrEqual(4)
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(64_000)
})

it('follows only the Mac color choice on board, open conversation and reconnect reads', async () => {
  const h = await setup()
  const { db } = h.deps
  const read = { action: 'read', session: h.page.cards[0]!.session }
  expect(h.page).toMatchObject({ theme: { id: 'default' } })
  setSetting(db, APPEARANCE_KEY, '{"color":"nord","text":"paper","icon":"seti"}')
  expect((await h.board()).theme).toEqual({ id: 'nord' })
  setSetting(db, APPEARANCE_KEY, '{"color":"light"}')
  expect(await h.send(read)).toMatchObject({ theme: { id: 'light' } })
  expect(await h.connect()('phone', { action: 'read' })).toMatchObject({ theme: { id: 'light' } })
  for (const value of ['broken', '{"color":"bad id"}', '{}']) {
    setSetting(db, APPEARANCE_KEY, value)
    expect(await h.send(read)).toMatchObject({ status: 'ok', theme: { id: 'default' } })
  }
})

it('sends only bounded resolved colors for the active file theme', async () => {
  const h = await setup()
  const colors = mobileColors(() => [255, 255, 255, 255])!
  const customTheme = { id: 'custom', colors: { ...colors, extra: 'private' }, file: 'private.json' }
  const { db } = h.deps
  setSetting(db, WINDOW_GROUND_KEY, JSON.stringify({ kind: 'light', background: '#fff', customTheme }))
  setSetting(db, APPEARANCE_KEY, '{"color":"custom"}')
  expect((await h.board()).theme).toEqual({ id: 'custom', light: true, colors })
  setSetting(db, APPEARANCE_KEY, '{"color":"slate"}')
  expect((await h.board()).theme).toEqual({ id: 'slate' })
})

it('sends unseen only for a recent row with output the Mac has not seen', async () => {
  const h = await setup()
  const { db } = h.deps
  const run = getRun(db, h.runId)!
  expect(h.page.cards[0]).toMatchObject({ section: 'Recent · Idle', unseen: true })
  expect(h.page.cards[0]?.workingSince).toBeUndefined()

  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(run.lastEventAt!) + RECENT_MS)
  onTestFinished(() => { clock.mockRestore() })
  const older = (await h.board()).cards[0]!
  expect(older).toMatchObject({ section: 'Previous work' })
  expect(older.unseen).toBeUndefined()

  setPinned(db, sessionRefKey(run.provider, run.nativeRef!), true)
  expect((await h.board()).cards[0]).toMatchObject({ section: 'Recent · Idle', unseen: true })
  expect(markOutputSeen(db, run.id)).toBe(true)
  expect((await h.board()).cards[0]!.unseen).toBeUndefined()
})

async function workingBoard() {
  const h = await setup()
  const { db } = h.deps
  let now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => ++now)
  onTestFinished(() => { clock.mockRestore() })
  const start = (name: string, parentRef?: string) => createRun(db, {
    instruction: name, provider: 'codex', model: 'default', effort: null, folder: h.root, status: 'running',
    nativeRef: name, permissionProfile: 'auto', parentRef,
  })
  const read = async (offset = 0, pinnedOnly = false) => await h.send({ action: 'read', trackBoard: true, offset, pinnedOnly }) as Board
  return { db, start, read, connect: h.connect }
}

it('fits ticket-heavy Home pages to the wire limit without dropping a session between pages', async () => {
  const { db, start, read } = await workingBoard()
  const ids = Array.from({ length: 10 }, (_, i) => {
    const run = start('Batch ' + i)
    const created = Array.from({ length: 100 }, (_, n) => {
      const id = `APP-${1000 + i * 100 + n}`
      return { at: 1, createdAt: n, ticket: { id, url: `https://linear.app/example-workspace/issue/${id}`,
        title: 'Example', status: 'In Progress', statusType: null, updatedAt: null, description: null } }
    })
    tickets.recordTickets(db, run.provider, run.nativeRef!, { created, seen: [] }, 1)
    return run.id
  })
  const first = await read()
  expect(first).toHaveProperty('more', true)
  const last = await read(first.cards.length)
  expect(last).toHaveProperty('more', false)
  expect(last.boardDigest).toEqual(first.boardDigest)
  for (const page of [first, last]) expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(64_000)
  const working = [...first.cards, ...last.cards].filter(card => card.section === 'Working')
  expect(working.map(card => card.session.split(':')[0])).toEqual(ids.reverse())
})

it('holds Working cards and their side sessions through activity, but admits arrivals and pin changes first', async () => {
  const { db, start, read, connect } = await workingBoard()
  const a = start('Alpha')
  const key = sessionRefKey(a.provider, a.nativeRef!)
  const one = start('One', key)
  const two = start('Two', key)
  const b = start('Bravo')
  const working = (page: Board) => page.cards.filter(c => c.section === 'Working').map(c => c.title)
  const first = await read()
  expect(working(first)).toEqual(['Bravo', 'Alpha', 'Two', 'One'])
  appendEvent(db, one.id, { type: 'tool.started', name: 'Read', summary: 'Read a file' })
  const updated = await read()
  expect(working(updated)).toEqual(working(first))
  expect(updated.boardDigest).toBe(first.boardDigest)
  // A fresh connection still starts in newest-activity order.
  expect(working(await connect()('phone', { action: 'read' }) as Board)).toEqual(['Alpha', 'One', 'Two', 'Bravo'])

  setRunStatus(db, two.id, 'idle')
  expect(working(await read())).toEqual(['Bravo', 'Alpha', 'One'])
  setRunStatus(db, a.id, 'idle')
  expect(working(await read())).toEqual(['Bravo', 'One'])
  setRunStatus(db, one.id, 'idle')
  expect(working(await read())).toEqual(['Bravo'])
  appendEvent(db, b.id, { type: 'tool.started', name: 'Read', summary: 'Review' })
  setRunStatus(db, a.id, 'running')
  expect(working(await read())).toEqual(['Alpha', 'Bravo'])
  setPinned(db, sessionRefKey(b.provider, b.nativeRef!), true)
  expect(working(await read())).toEqual(['Bravo', 'Alpha'])
  start('Charlie')
  expect(working(await read())).toEqual(['Bravo', 'Charlie', 'Alpha'])
  setPinned(db, sessionRefKey(b.provider, b.nativeRef!), false)
  expect(working(await read())).toEqual(['Bravo', 'Charlie', 'Alpha'])
})

it('keeps a working session on its page when its tool call lands between page reads', async () => {
  const { db, start, read } = await workingBoard()
  const runs = Array.from({ length: 31 }, (_, i) => start('Review ' + i))
  const first = await read(0)
  expect(first.cards).toHaveLength(30)
  expect(first.cards[0]!.title).toBe('Review 30')
  appendEvent(db, runs[0]!.id, { type: 'tool.started', name: 'Read', summary: 'Review' })
  const next = await read(30)
  expect(next.boardDigest).toBe(first.boardDigest)
  expect(next.cards[0]!.title).toBe('Review 0')
  expect(new Set([...first.cards, ...next.cards].map(c => c.session)).size).toBe(32)
})

it('treats a family returning from Needs you and a directly pinned sibling as arrivals', async () => {
  const { db, start, read } = await workingBoard()
  const parent = start('Parent')
  const key = sessionRefKey(parent.provider, parent.nativeRef!)
  const one = start('One', key)
  const two = start('Two', key)
  start('Other')
  const titles = async () => (await read()).cards.map(c => c.title)
  expect((await titles()).slice(0, 2)).toEqual(['Other', 'Parent'])
  setRunStatus(db, one.id, 'idle')
  setWaitsOnYou(db, one.id, true)
  expect((await read()).cards[0]).toMatchObject({ section: 'Needs you', title: 'One' })
  setWaitsOnYou(db, one.id, false)
  setRunStatus(db, one.id, 'running')
  expect((await titles()).slice(0, 4)).toEqual(['Parent', 'Two', 'One', 'Other'])
  setPinned(db, childPinKey(sessionRefKey(two.provider, two.nativeRef!)), true)
  expect((await titles())[0]).toBe('Two')
  setPinned(db, childPinKey(sessionRefKey(one.provider, one.nativeRef!)), true)
  expect((await titles()).slice(0, 2)).toEqual(['One', 'Two'])
})

it('does not move a pinned working parent for a request hidden by the Pinned filter', async () => {
  const { db, start, read } = await workingBoard()
  const parent = start('Parent')
  const key = sessionRefKey(parent.provider, parent.nativeRef!)
  const child = start('Child', key)
  const other = start('Other')
  setPinned(db, key, true)
  setPinned(db, sessionRefKey(other.provider, other.nativeRef!), true)
  const pinned = async () => (await read(0, true)).cards.map(c => c.title)
  expect(await pinned()).toEqual(['Other', 'Parent'])
  setRunStatus(db, child.id, 'idle')
  setWaitsOnYou(db, child.id, true)
  expect((await read()).cards[0]).toMatchObject({ section: 'Needs you', title: 'Child' })
  expect(await pinned()).toEqual(['Other', 'Parent'])
})

it.each([0, RECENT_MS + 1])('holds idle parents aged %i ms on their page during child activity', async age => {
  const { db, start, read } = await workingBoard()
  const family = (name: string) => {
    const root = start(name)
    setRunStatus(db, root.id, 'idle')
    db.prepare('UPDATE runs SET last_event_at = last_event_at - ? WHERE id = ?').run(age, root.id)
    return start(name + ' worker', sessionRefKey(root.provider, root.nativeRef!))
  }
  const older = family('First')
  family('Second')
  for (let i = 0; i < (age ? 26 : 27); i++) start('Other ' + i)
  const first = await read()
  expect(first.cards[29]!.title).toBe('Second')
  appendEvent(db, older.id, { type: 'tool.started', name: 'Read', summary: 'Review' })
  const last = await read(30)
  expect(last.boardDigest).toBe(first.boardDigest)
  expect(last.cards[0]!.title).toBe('First')
})

it('sends the desktop host and turn start for the live row without its step details', async () => {
  const h = await setup()
  const { db } = h.deps
  const parent = getRun(db, h.runId)!
  const sentAt = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(sentAt)
  onTestFinished(() => { clock.mockRestore() })
  const child = await h.deps.supervisor.startRun('codex', { text: 'Review the checkout', images: [] }, {
    folder: h.root, parentRef: sessionRefKey(parent.provider, parent.nativeRef!), model: 'openrouter/auto-code',
  })
  clock.mockReturnValue(sentAt + 1200)
  h.codex.emit(child.id, { type: 'turn.started' })
  h.codex.emit(child.id, { type: 'tool.started', name: 'Read', summary: 'private-step.txt' })
  const untimed = createRun(db, {
    instruction: 'Untimed run', provider: 'gemini', model: 'gemini-4-hydrogen', effort: null, folder: h.root,
    status: 'running', nativeRef: 'untimed-run', permissionProfile: 'auto',
  })

  db.prepare('UPDATE runs SET started_by_managed_agent = 1 WHERE id = ?').run(parent.id)
  const cardFor = (cards: Board['cards'], id: string) => cards.find(card => card.session.startsWith(id + ':'))!
  const { cards } = await h.board()
  const live = cardFor(cards, child.id)
  expect(live).toMatchObject({ section: 'Working', provider: 'openrouter', workingSince: sentAt })
  expect(live.startedByManagedAgent).toBeUndefined()
  expect(live.unseen).toBeUndefined()
  expect(JSON.stringify(live)).not.toMatch(/private-step\.txt|openrouter\/auto-code/)
  expect(cardFor(cards, parent.id)).toMatchObject({ section: 'Recent · Idle', provider: 'claude', startedByManagedAgent: true, unseen: true })
  expect(cardFor(cards, parent.id).workingSince).toBeUndefined()
  const withoutStart = cardFor(cards, untimed.id)
  expect(withoutStart).toMatchObject({ section: 'Working', provider: 'gemini' })
  expect(withoutStart.workingSince).toBeUndefined()

  h.codex.emit(child.id, { type: 'request.opened', providerRequestId: 'test', kind: 'approval', prompt: {} })
  const waiting = cardFor((await h.board()).cards, child.id)
  expect(waiting).toMatchObject({ section: 'Needs you', provider: 'openrouter', priorityRequest: true })
  expect(waiting.workingSince).toBeUndefined()
  expect(waiting.unseen).toBeUndefined()
})

it.each(['claude', 'codex', 'gemini'] as const)('starts and continues one %s card across reconnects', async provider => {
  const h = await setup(provider)
  const bytes = Buffer.alloc(24_000, 42)
  const file = { mediaType: 'text/plain', name: 'input.txt', data: bytes.toString('base64') }
  const initial = { ...h.start, text: '', images: [file] }
  const parsed = vi.spyOn(fileBoundary, 'parseMessage')
  const writes = vi.spyOn(atomic, 'writeFileAtomic')
  onTestFinished(() => { parsed.mockRestore(); writes.mockRestore() })
  const created = await h.send(initial)
  expect(parsed).toHaveBeenCalledTimes(1)
  const filesWritten = () => writes.mock.calls.filter(([, value]) => Buffer.isBuffer(value) && value.equals(bytes))
  expect(filesWritten()).toHaveLength(1)
  expect(created).toMatchObject({ status: 'accepted', session: expect.any(String) })
  const again = h.connect()
  expect(await again('phone', initial)).toEqual(created)
  expect(filesWritten()).toHaveLength(1)
  expect(await again('phone', { action: 'receipt', id: 'first' })).toEqual(created)
  expect(await h.send({ ...initial, images: [{ ...file, data: 'Zm9v' }] })).toEqual({ status: 'conflict' })
  if (!('session' in created) || typeof created.session !== 'string') throw new Error('Missing card')
  const { session } = created
  const agent = provider === 'claude' ? h.agent : h[provider]
  const first = agent.callsOf('start').at(-1)!
  const id = first.cfg.runId
  expect(first.firstMessage).toBe('')
  const stored = first.images![0]!
  expect(stored).toMatchObject({ mediaType: 'text/plain', name: 'input.txt' })
  expect(await readFile(stored.path)).toEqual(bytes)
  expect(listBoardRuns(h.deps.db)).toHaveLength(2)
  expect(getRun(h.deps.db, id)).toMatchObject({ provider, folder: h.root, permissionProfile: 'auto' })
  expect((await h.board()).cards.find(c => c.session === session)).toMatchObject({ provider })
  const read = { action: 'read', session }
  const page = await h.send(read)
  expect(page).toMatchObject({ status: 'ok', session, attachments: true, messages: [''],
    details: [{ files: ['input.txt'], images: 0 }] })
  expect(JSON.stringify(page)).not.toContain(stored.path)
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/q0cAAAAASUVORK5CYII='
  const reply = { action: 'reply', text: 'one more', session, id: 'second', images: [{ mediaType: 'image/png', data: png }] }
  expect(await h.send(reply)).toEqual({ status: 'busy' })
  agent.emit(id, { type: 'turn.completed' })
  expect(await h.send(reply)).toEqual({ status: 'accepted' })
  expect(await again('phone', reply)).toEqual({ status: 'accepted' })
  expect(agent.callsOf('send')).toHaveLength(1)
  const sent = agent.callsOf('send')[0]!
  expect(sent).toMatchObject({ runId: id, text: 'one more', images: [{ mediaType: 'image/png' }] })
  expect(await readFile(sent.images![0]!.path, 'base64')).toBe(png)
  expect(await h.send({ action: 'receipt', session: h.page.cards[0]!.session, id: 'second' })).toEqual({ status: 'missing' })
  agent.emit(id, { type: 'request.opened', providerRequestId: 'q', kind: 'approval', prompt: {} })
  expect(await h.send(read)).toMatchObject({ blocked: 'Review this request on your Mac.' })
  expect(await h.send({ action: 'allow', session, generation: 'q', id: 'three' })).toEqual({ status: 'stale' })
  setNativeRef(h.deps.db, id, 'other')
  expect(await h.send(read)).toEqual({ status: 'unavailable' })
})

it('rejects foreign devices, stale choices, arbitrary paths and hidden sessions', async () => {
  const h = await setup()
  const session = h.page.cards[0]!.session
  expect(await h.handle('other', { action: 'read' })).toEqual({ status: 'denied' })
  expect(await h.handle('other', h.start)).toEqual({ status: 'denied' })
  for (const change of [{ project: '/' }, { revision: 'old' }, { effort: 'other' }, { model: 'other' }]) {
    expect(await h.send({ ...h.start, ...change })).toEqual({ status: 'stale' })
  }
  expect(await h.send({ ...h.start, text: ' !whoami' })).toEqual({ status: 'invalid' })
  h.hidden.add('claude')
  expect((await h.board()).cards).toEqual([])
  expect(await h.send({ action: 'read', session })).toEqual({ status: 'unavailable' })
  h.revoke()
  expect(await h.send({ action: 'read' })).toEqual({ status: 'denied' })
  expect(listBoardRuns(h.deps.db)).toHaveLength(1)
})

it('cancels a revoked Start during provider preparation before the first write', async () => {
  const h = await setup()
  const entered = deferred<AbortSignal>()
  const release = deferred()
  const start = h.agent.start.bind(h.agent)
  h.agent.start = async (cfg, message, signal) => {
    entered.resolve(signal!)
    await release.promise
    signal!.throwIfAborted()
    return start(cfg, message, signal)
  }
  const request = h.send(h.start)
  const signal = await entered.promise
  expect(signal.aborted).toBe(false)
  h.revoke()
  h.connect()
  release.resolve()
  expect(await request).toEqual({ status: 'denied' })
  expect(signal.aborted).toBe(true)
  expect(h.agent.callsOf('start').filter(call => call.firstMessage === h.start.text)).toHaveLength(0)
})

it('honors revocation while checking a model, before creating the run', async () => {
  const h = await setup()
  h.agent.checkModel = async () => h.revoke()
  expect(await h.send(h.start)).toEqual({ status: 'denied' })
  expect(listBoardRuns(h.deps.db)).toHaveLength(1)
})

it('distinguishes an inferred follow-up from a question or approval on the same session', async () => {
  const h = await setup()
  setWaitsOnYou(h.deps.db, h.runId, true)
  expect((await h.board()).cards).toMatchObject([{ section: 'Needs you', detail: 'Follow-up' }])
  h.agent.emit(h.runId, { type: 'request.opened', providerRequestId: 'ask', kind: 'question', prompt: {} })
  expect((await h.board()).cards).toMatchObject([{ section: 'Needs you', detail: 'Question' }])
  h.agent.emit(h.runId, { type: 'request.opened', providerRequestId: 'approve', kind: 'approval', prompt: {} })
  expect((await h.board()).cards).toMatchObject([{ section: 'Needs you', detail: 'Approval' }])
})

it('directs managed approvals to the Mac without offering a phone decision', async () => {
  const h = await setup()
  const review = vi.spyOn(reviews, 'hasManagedReview').mockImplementation((db, id) => db === h.deps.db && id === h.runId)
  try {
    expect((await h.board()).cards).toMatchObject([{ section: 'Needs you', detail: 'Review on Mac', priorityRequest: true }])
  } finally {
    review.mockRestore()
  }
})

it('reflects desktop group pins and opens a new Scratch thread without exposing it as a project', async () => {
  const h = await setup('codex')
  await h.send({ ...h.start, project: h.page.projects.find(p => p.label === 'Scratch')!.id })
  h.agent.emit(h.runId, { type: 'request.opened', providerRequestId: 'test', kind: 'approval', prompt: {} })
  const keys = listBoardRuns(h.deps.db).map(({ run }) => sessionRefKey(run.provider, run.nativeRef!))
  const group = makeGroup(h.deps.db, keys, 'One project')
  setPinned(h.deps.db, groupCardKey(group.id), true)
  const { cards, projects } = await h.board()
  expect(cards).toHaveLength(2)
  expect(cards.every(c => c.group === 'One project' && c.pinned)).toBe(true)
  expect(cards).toMatchObject([{ section: 'Needs you', detail: 'Approval' }, { section: 'Working', detail: '' }])
  expect(projects).toHaveLength(2)
})

function pinRequest(card: Board['cards'][number], pinned = !card.pin!.pinned) {
  return { action: 'pin', session: card.session, generation: card.pin!.generation, pinned }
}

it('keeps a late background job readable and pinnable after automatic completion', async () => {
  const h = await setup()
  const { db } = h.deps
  h.controls(true)
  setManagedResult(db, h.runId, 'done')
  expect((await h.board()).cards).toEqual([])
  trackOrbitSession(db, h.runId)
  const jobs = [{ id: 'job', kind: 'shell', name: 'Check', startedAt: null, activity: null }]
  db.prepare('UPDATE external_sessions SET record_activity_at = ?, background_job_list = ? WHERE run_id = ?')
    .run(Date.parse(getRun(db, h.runId)!.lastEventAt!), JSON.stringify(jobs), h.runId)
  const [card] = (await h.board()).cards
  expect(card).toMatchObject({ section: 'Working' })
  expect(runDoneMark(db, getRun(db, h.runId)!)?.doneAt).toBeNull()
  expect(await h.send(pinRequest(card!))).toEqual({ status: 'ok' })
})

it('writes canonical pins, broadcasts once, and rejects replay even after desktop returns to the original state', async () => {
  const h = await setup()
  const { db } = h.deps
  const run = getRun(db, h.runId)!
  const key = sessionRefKey(run.provider, run.nativeRef!)
  h.controls(true)
  const pin = pinRequest((await h.board()).cards[0]!)
  expect(await h.send({ ...pin, pinned: false })).toEqual({ status: 'ok' })
  expect(h.boardChanged).not.toHaveBeenCalled()
  expect(await h.send(pin)).toEqual({ status: 'ok' })
  expect(boardLayout(db).pinned).toEqual([key])
  expect(await h.connect()('phone', pin)).toEqual({ status: 'stale' })
  expect(h.boardChanged).toHaveBeenCalledTimes(1)
  const unpin = pinRequest((await h.board()).cards[0]!)
  expect(unpin.pinned).toBe(false)
  setPinned(db, key, false)
  expect((await h.board()).cards[0]).toMatchObject({ pinned: false, pin: { pinned: false } })
  expect(await h.connect()('phone', pin)).toEqual({ status: 'stale' })
  expect(boardLayout(db).pinned).toEqual([])
  setPinned(db, key, true)
  expect(await h.send(unpin)).toEqual({ status: 'stale' })
  expect(await h.send(pinRequest((await h.board()).cards[0]!))).toEqual({ status: 'ok' })
  expect(boardLayout(db).pinned).toEqual([])
  expect(h.boardChanged).toHaveBeenCalledTimes(2)
})

it('scopes pin writes to the current Home grant and eligible card', async () => {
  const h = await setup()
  expect(h.page.cards[0]!.pin).toBeUndefined()
  h.controls(true)
  const pin = pinRequest((await h.board()).cards[0]!)
  expect(await h.handle('other', pin)).toEqual({ status: 'denied' })
  expect(await h.send({ ...pin, pinned: 'true' })).toEqual({ status: 'denied' })
  expect(await h.send({ ...pin, cardKey: 'group:anywhere' })).toEqual({ status: 'denied' })
  h.controls(false)
  expect(await h.send(pin)).toEqual({ status: 'denied' })
  h.controls(true)
  expect(await h.send(pin)).toEqual({ status: 'stale' })
  const current = pinRequest((await h.board()).cards[0]!)
  h.hidden.add('claude')
  expect(await h.send(current)).toEqual({ status: 'unavailable' })
  h.hidden.clear()
  setRunDone(h.deps.db, h.runId, true)
  expect(await h.send(current)).toEqual({ status: 'unavailable' })
  setRunDone(h.deps.db, h.runId, false)
  setNativeRef(h.deps.db, h.runId, 'replacement')
  expect(await h.send(current)).toEqual({ status: 'unavailable' })
  h.revoke()
  expect(await h.send(current)).toEqual({ status: 'denied' })
  expect(boardLayout(h.deps.db).pinned).toEqual([])
  expect(h.boardChanged).not.toHaveBeenCalled()
})

it('writes group and direct side-session pins independently and lists each matching session once', async () => {
  const h = await setup()
  const { db } = h.deps
  const parent = getRun(db, h.runId)!
  const parentKey = sessionRefKey(parent.provider, parent.nativeRef!)
  const start = (text: string, parentRef?: string) => h.deps.supervisor.startRun('codex',
    { text, images: [] }, { folder: h.root, parentRef })
  const child = await start('Side session', parentKey)
  const sibling = await start('Other side session', parentKey)
  const other = await start('Other group member')
  const group = makeGroup(db, [parentKey, sessionRefKey(other.provider, other.nativeRef!)], 'Review')
  const childKey = childPinKey(sessionRefKey(child.provider, child.nativeRef!))
  const groupKey = groupCardKey(group.id)
  const find = async (id: string) => (await h.board()).cards.find(card => card.session.startsWith(id + ':'))!
  h.controls(true)
  const parentCard = await find(parent.id)
  expect(parentCard.pin).toMatchObject({ group: 'Review', pinned: false })
  expect(await h.send(pinRequest(parentCard))).toEqual({ status: 'ok' })
  const side = await find(child.id)
  expect(side).toMatchObject({ pinned: true, parent: parentCard.session, pin: { pinned: false } })
  expect(await h.send(pinRequest(side))).toEqual({ status: 'ok' })
  expect(boardLayout(db).pinned).toEqual([groupKey, childKey])

  const filtered = await h.send({ action: 'read', pinnedOnly: true }) as Board
  const ids = filtered.cards.map(card => card.session.split(':')[0])
  expect(ids).toHaveLength(3)
  expect(ids).toEqual(expect.arrayContaining([parent.id, other.id, child.id]))
  expect(ids).not.toContain(sibling.id)
  expect(await h.send(pinRequest(await find(child.id)))).toEqual({ status: 'ok' })
  expect(boardLayout(db).pinned).toEqual([groupKey])

  const staleGroup = pinRequest(await find(parent.id))
  ungroup(db, group.id)
  expect(await h.send(staleGroup)).toEqual({ status: 'stale' })
  expect(boardLayout(db).pinned).toEqual([])
})

it('uses one pin across desktop and iPhone as a side session gains and loses its parent card', async () => {
  const h = await setup()
  const { db } = h.deps
  const parent = getRun(db, h.runId)!
  const parentKey = sessionRefKey(parent.provider, parent.nativeRef!)
  const child = await h.deps.supervisor.startRun('codex', { text: 'Side session', images: [] }, { folder: h.root, parentRef: parentKey })
  const key = sessionRefKey(child.provider, child.nativeRef!)
  const direct = childPinKey(key)
  const find = async () => (await h.board()).cards.find(card => card.session.startsWith(child.id + ':'))!
  const desktop = () => {
    const layout = boardLayout(db)
    const families = boardFamilies(boardRows(db, [], { home: h.root }), layout, Date.now())
    return { cards: arrangeBoard(families, layout), tabs: pinnedTabs(families, layout).map(tab => tab.card.key) }
  }
  const parentTime = (at: number) => db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(at, parent.id)
  h.controls(true)

  h.hidden.add('claude')
  const hiddenParent = await find()
  expect(hiddenParent.parent).toBeUndefined()
  expect(await h.send(pinRequest(hiddenParent))).toEqual({ status: 'ok' })
  expect(desktop().tabs).toEqual([direct])

  parentTime(Date.now() - PREVIOUS_MS - 1)
  expect(desktop().cards).toMatchObject([{ key, pinned: true }])
  setPinned(db, key, true)
  expect(desktop().tabs).toEqual([direct])
  setPinned(db, key, false)
  expect(desktop().tabs).toEqual([])

  expect(await h.send(pinRequest(await find()))).toEqual({ status: 'ok' })
  expect(desktop().tabs).toEqual([direct])
  parentTime(Date.now())
  h.hidden.clear()
  expect((await find()).parent).toBe(h.page.cards[0]!.session)
  setPinned(db, direct, true)
  expect(desktop().tabs).toEqual([direct])
  expect(await h.send(pinRequest(await find()))).toEqual({ status: 'ok' })
  expect(desktop().tabs).toEqual([])
  expect((await find()).parent).toBe(h.page.cards[0]!.session)

  db.prepare('INSERT INTO board_cards (card_key, pinned_at, pin_position) VALUES (?, 5, 1)').run(key)
  expect(desktop().tabs).toEqual([direct])
  expect((await find()).pin?.pinned).toBe(true)
  expect(await h.send(pinRequest(await find()))).toEqual({ status: 'ok' })
  expect(desktop().tabs).toEqual([])

  parentTime(Date.now() - PREVIOUS_MS - 1)
  setPinned(db, key, true)
  const other = await h.deps.supervisor.startRun('codex', { text: 'Group member', images: [] }, { folder: h.root })
  const group = makeGroup(db, [key, sessionRefKey(other.provider, other.nativeRef!)], 'Review')
  expect(desktop().tabs).toEqual([groupCardKey(group.id)])
  const grandchild = await h.deps.supervisor.startRun('codex', { text: 'Nested', images: [] }, { folder: h.root, parentRef: key })
  parentTime(Date.now())
  h.hidden.add('claude')
  const nested = (await h.board()).cards.find(card => card.session.startsWith(grandchild.id + ':'))!
  expect(nested.pinned).toBe(false)
  expect(nested.group).not.toBe('Review')
  setPinned(db, groupCardKey(group.id), false)
  const beforeAging = await find()
  expect(beforeAging.pin?.group).toBeUndefined()
  parentTime(Date.now() - PREVIOUS_MS - 1)
  expect(await h.send(pinRequest(beforeAging))).toEqual({ status: 'stale' })
  const afterAging = await find()
  expect(afterAging.pin?.group).toBe('Review')
  expect(await h.send(pinRequest(afterAging))).toEqual({ status: 'ok' })
  expect(desktop().tabs).toEqual([groupCardKey(group.id)])
})

it('reads a running child’s tall prompt and Markdown independently of its parent', async () => {
  const h = await setup()
  const parent = getRun(h.deps.db, h.runId)!
  const prompt = 'Review the child checkout\n' + 'Check the next line\n'.repeat(160)
  const child = await h.deps.supervisor.startRun('codex', { text: prompt, images: [] },
    { folder: h.root, parentRef: sessionRefKey(parent.provider, parent.nativeRef!) })
  const { cards } = await h.board()
  const parentSession = h.page.cards[0]!.session
  const card = cards.find(c => c.session.startsWith(child.id + ':'))!
  expect(card.parent).toBe(parentSession)

  const read = { action: 'read', session: card.session }
  const initial = await h.send(read)
  const waiting = 'Waiting for the Mac to finish.'
  expect(initial).toMatchObject({ status: 'ok', session: card.session, folder: h.root,
    blocked: waiting, messages: [prompt], roles: ['user'], lastMessage: expect.any(String) })
  expect(await h.send({ action: 'reply', id: 'while-running', session: card.session, text: 'Wait' })).toEqual({ status: 'busy' })

  const code = 'console.log("Child output")\n'.repeat(140)
  const answer = '## Child result\n\n```ts\n' + code + '```'
  h.codex.emit(child.id, { type: 'message', role: 'assistant', text: answer, final: true })
  const updated = await h.send(read)
  expect(updated).toMatchObject({ status: 'ok', session: card.session, messages: [prompt, answer],
    roles: ['user', 'assistant'], details: [null, { markdown: [
      expect.objectContaining({ t: 'h' }), expect.objectContaining({ t: 'code', lang: 'ts', v: code.trimEnd() }),
    ] }], lastMessage: expect.any(String) })
  if ('lastMessage' in initial && 'lastMessage' in updated) expect(updated.lastMessage).not.toBe(initial.lastMessage)
  expect(await h.send({ ...read, session: parentSession })).toMatchObject({
    session: parentSession, messages: ['Check the checkout totals', 'Two checks failed. Should I rerun them?'],
  })
})

it('links pinned side sessions to their eligible family root across providers and named groups', async () => {
  const h = await setup()
  const parent = getRun(h.deps.db, h.runId)!
  const parentKey = sessionRefKey(parent.provider, parent.nativeRef!)
  const start = (text: string, parentRef?: string) => h.deps.supervisor.startRun('codex',
    { text, images: [] }, { folder: h.root, parentRef })
  const sameTitle = await start(h.page.cards[0]!.title)
  const child = await start('Review authentication', parentKey)
  const grandchild = await start('Review errors', sessionRefKey(child.provider, child.nativeRef!))
  const childKey = sessionRefKey(child.provider, child.nativeRef!)
  setPinned(h.deps.db, childPinKey(childKey), true)
  makeGroup(h.deps.db, [parentKey, sessionRefKey(sameTitle.provider, sameTitle.nativeRef!)], 'Release reviews')

  h.codex.emit(child.id, { type: 'request.opened', providerRequestId: 'q', kind: 'approval', prompt: {} })
  const { cards } = await h.board()
  const parentSession = h.page.cards[0]!.session
  const review = cards.find(c => c.title === 'Review authentication')!
  expect(cards).toHaveLength(4)
  expect(cards.filter(c => c.parent === undefined)).toHaveLength(2)
  expect(cards.filter(c => c.parent === parentSession)).toMatchObject([
    { title: 'Review authentication', pinned: true, section: 'Needs you', detail: 'Approval' },
    { title: 'Review errors', pinned: false, section: 'Working' },
  ])
  expect(cards.every(c => c.group === 'Release reviews')).toBe(true)
  expect(cards.filter(c => c.sideSession).map(c => c.parentTitle)).toEqual([h.page.cards[0]!.title, h.page.cards[0]!.title])
  expect(await h.send({ action: 'read', session: review.session })).toMatchObject({
    status: 'ok', session: review.session, messages: ['Review authentication'],
  })

  h.hidden.add('claude')
  const filtered = await h.board()
  expect(filtered.cards.map(c => c.session.split(':')[0])).toEqual([child.id, grandchild.id, sameTitle.id])
  expect(filtered.cards[0]).toMatchObject({ session: review.session, section: 'Needs you', pinned: true, sideSession: true })
  expect(filtered.cards[0]!.parent).toBeUndefined()
  expect(filtered.cards[0]!.parentTitle).toBeUndefined()
  expect(filtered.cards[0]!.group).toBeUndefined()
  expect(filtered.cards[1]?.parent).toBe(review.session)
  expect(JSON.stringify(filtered.cards)).not.toContain(parentSession)
  expect(filtered.cards[0]!.differentFolder).toBeUndefined()
  expect(await h.send({ action: 'read', session: parentSession })).toEqual({ status: 'unavailable' })
  expect(await h.send({ action: 'read', session: review.session })).toMatchObject({ status: 'ok' })
})

it('does not send unavailable parent metadata for a side session of a Full session', async () => {
  const h = await setup('codex')
  const privateFolder = join(h.root, 'Private project')
  await mkdir(privateFolder)
  const parent = await h.deps.supervisor.startRun('codex',
    { text: 'Private parent', images: [] }, { folder: privateFolder, permissionProfile: 'full' })
  await h.deps.supervisor.startRun('codex', { text: 'Shareable child', images: [] },
    { folder: h.root, parentRef: sessionRefKey(parent.provider, parent.nativeRef!) })
  const board = await h.board()
  expect(JSON.stringify(board)).not.toMatch(/Private parent|Private project/)
  const { cards } = board
  expect(cards.every(c => c.parent === undefined && c.parentTitle === undefined && c.group === undefined)).toBe(true)
  const child = cards.find(c => c.title === 'Shareable child')!
  expect(child.sideSession).toBe(true)
  expect(child.differentFolder).toBeUndefined()
  expect(await h.send({ action: 'read', session: child.session })).toMatchObject({ status: 'ok' })
})

it('bounds parent titles for compatibility and distinguishes folders with equal labels', async () => {
  const h = await setup()
  const parent = getRun(h.deps.db, h.runId)!
  const title = 'Release overview ' + 'x'.repeat(76) + ' Searchable suffix'
  renameInOrbit(h.deps.db, parent.provider, parent.nativeRef!, title)
  const folder = join(h.root, basename(h.root))
  await mkdir(folder)
  await h.deps.supervisor.startRun('codex', { text: 'Independent review', images: [] },
    { folder, parentRef: sessionRefKey(parent.provider, parent.nativeRef!) })
  const readChild = async () => (await h.board()).cards.find(c => c.title === 'Independent review')
  expect(await readChild()).toMatchObject({
    parent: h.page.cards[0]!.session, parentTitle: title, group: title.slice(0, 80), sideSession: true,
    folder: basename(h.root), differentFolder: true,
  })

  const unicodeTitle = 'x'.repeat(79) + '🔍' + 'y'.repeat(58) + '🚀'
  renameInOrbit(h.deps.db, parent.provider, parent.nativeRef!, unicodeTitle)
  expect(await readChild()).toMatchObject({ parentTitle: unicodeTitle.slice(0, 139), group: unicodeTitle.slice(0, 79) })
})

it('removes a terminal-held card and its folder, even if a start was already being checked', async () => {
  const h = await setup()
  const held = vi.spyOn(h.deps.supervisor, 'terminalHolds').mockReturnValue(false)
  h.agent.checkModel = async () => { held.mockReturnValue(true) }
  expect(await h.send(h.start)).toEqual({ status: 'failed' })
  expect(await h.board()).toMatchObject({ cards: [], projects: [{ label: 'Scratch' }] })
  expect(await h.send({ action: 'read', session: h.page.cards[0]!.session })).toEqual({ status: 'unavailable' })
  expect(listBoardRuns(h.deps.db)).toHaveLength(1)
})

it('rejects a start when the requested provider disappears during the check', async () => {
  const h = await setup('gemini')
  h.gemini.checkModel = async () => { h.hidden.add('gemini') }
  expect(await h.send(h.start)).toEqual({ status: 'failed' })
  expect(h.gemini.callsOf('start')).toHaveLength(0)
})

it.each([[1, 0], [10, 0], [100, 0], [1_000, 0], [1, 999], [1_000, 1_000]])(
  'checks one live Start member per boundary with %i same-folder and %i unrelated rows', async (membersHere, membersElsewhere) => {
  const h = await setup()
  const { db } = h.deps
  const other = join(h.root, 'other')
  await mkdir(other)
  const seed = db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
    INSERT INTO runs (id, provider, folder, permission_profile, instruction, native_ref, status, started_at, last_event_at)
    SELECT ?2 || n.i, 'codex', ?2, 'auto', 'Example', ?2 || n.i, 'idle', 1, 1 FROM n`)
  seed.run(membersHere, h.root)
  if (membersElsewhere) seed.run(membersElsewhere, other)
  const page = await h.board()
  const rows = vi.spyOn(StatementSync.prototype, 'all')
  const reads = vi.spyOn(StatementSync.prototype, 'get')
  const members = () => reads.mock.calls.filter((args, index) => (args as unknown[])[0] === h.runId &&
    (reads.mock.contexts[index] as StatementSync).sourceSQL.includes('WHERE r.id = ?')).length
  onTestFinished(() => { rows.mockRestore(); reads.mockRestore() })
  const stages: number[] = []
  const start = h.agent.start.bind(h.agent)
  h.agent.start = (cfg, message, signal) => {
    stages.push(members())
    return start(cfg, { ...message, beforeCreate: () => { message.beforeCreate?.(); stages.push(members()) },
      beforeWrite: () => { message.beforeWrite?.(); stages.push(members()) } }, signal)
  }
  const result = await h.send(h.start)
  expect(result.status).toBe('accepted')
  expect(await h.send(h.start)).toEqual(result)
  expect(members()).toBe(5)
  expect(stages).toEqual([3, 4, 5])
  const scratch = page.projects.find(p => p.label === 'Scratch')!
  expect(await h.send({ ...h.start, id: 'scratch', project: scratch.id })).toMatchObject({ status: 'accepted' })
  expect(stages).toEqual([3, 4, 5, 5, 5, 5])
  expect(rows.mock.contexts.map(context => (context as StatementSync).sourceSQL)).not.toEqual(
    expect.arrayContaining([expect.stringContaining('approval.id AS approval_id')]))
  expect(h.agent.callsOf('start')).toHaveLength(3) // One fixture run and one per distinct Start.
})

it('checks an alternative member when the offered session is no longer eligible', async () => {
  const h = await setup()
  const { db } = h.deps
  const replacement = createRun(db, { instruction: 'Example', provider: 'codex', folder: h.root,
    model: listedModels('codex', {})[0]!.id, nativeRef: 'alternative', status: 'idle', permissionProfile: 'auto', effort: null })
  db.prepare("UPDATE runs SET permission_profile = 'full' WHERE id = ?").run(h.runId)
  const seek = vi.spyOn(StatementSync.prototype, 'iterate')
  onTestFinished(() => seek.mockRestore())
  expect(await h.send(h.start)).toMatchObject({ status: 'accepted' })
  const finds = seek.mock.contexts.filter(context => (context as StatementSync).sourceSQL.includes('SELECT r.id FROM runs r WHERE r.folder'))
  expect(finds).toHaveLength(1)
  expect(getRun(db, replacement.id)?.folder).toBe(h.root)
})

it.each(['grant', 'project', 'model', 'visibility', 'folder', 'stop'] as const)('refuses the first native write after a change to %s', async change => {
  const h = await setup()
  const { db } = h.deps
  const folder = join(h.root, 'project')
  await mkdir(folder)
  db.prepare('UPDATE runs SET folder=? WHERE id=?').run(folder, h.runId)
  const page = await h.board()
  const project = page.projects.find(p => p.label === '~/project')!
  const write = vi.fn()
  const start = h.agent.start.bind(h.agent)
  h.agent.start = async (cfg, message, signal) => {
    message.beforeCreate?.()
    if (change === 'grant') h.controls(true)
    else if (change === 'project') {
      // Even a native reference assigned to the new run cannot make it its own eligible member.
      setNativeRef(db, cfg.runId, 'new-native-ref')
      setRunDone(db, h.runId, true)
    } else if (change === 'model') setRunModel(db, cfg.runId, 'different-model')
    else if (change === 'visibility') h.hidden.add('claude')
    else if (change === 'folder') {
      await rename(folder, join(h.root, 'moved'))
      await mkdir(folder)
    } else db.prepare('UPDATE runs SET stopping_at = 1 WHERE id = ?').run(cfg.runId)
    message.beforeWrite?.()
    write()
    return start(cfg, { ...message, beforeCreate: undefined, beforeWrite: undefined }, signal)
  }
  expect(await h.send({ ...h.start, project: project.id, pendingReceipt: true })).toEqual({ status: 'failed' })
  expect(write).not.toHaveBeenCalled()
})

it('keeps Full sessions off Home and preserves card identities across pages', async () => {
  const h = await setup()
  const start = (permissionProfile: 'auto' | 'full', parentRef?: string) => h.deps.supervisor.startRun('codex',
    { text: 'Another thread', images: [] }, { folder: h.root, permissionProfile, parentRef })
  await start('full')
  expect((await h.board()).cards).toHaveLength(1)
  const parent = getRun(h.deps.db, h.runId)!
  const child = await start('auto', sessionRefKey(parent.provider, parent.nativeRef!))
  for (let i = 1; i < 30; i++) await start('auto')
  const first = await h.send({ action: 'read', trackBoard: true }) as Board
  expect(first).toMatchObject({ more: true })
  expect(first.cards).toHaveLength(30)
  expect(first.boardDigest).toEqual(expect.any(String))
  expect((await h.board()).boardDigest).toBeUndefined()
  const last = await h.send({ action: 'read', offset: 30, trackBoard: true }) as Board
  expect(last).toMatchObject({ more: false, boardDigest: first.boardDigest })
  expect(last.cards).toHaveLength(1)
  expect(new Set([...first.cards, ...last.cards].map(c => c.session)).size).toBe(31)
  expect(last.cards[0]!.session).toBe(h.page.cards[0]!.session)
  const side = first.cards.find(c => c.parent === last.cards[0]!.session)!
  expect(side.session.split(':')[0]).toBe(child.id)
  expect(side).toMatchObject({ parentTitle: last.cards[0]!.title, sideSession: true })
  expect(await h.send({ action: 'read', session: side.session })).toMatchObject({ status: 'ok' })
  renameInOrbit(h.deps.db, parent.provider, parent.nativeRef!, 'Renamed between reads')
  const changed = await h.send({ action: 'read', offset: 30, trackBoard: true }) as Board
  expect(changed.cards[0]!.title).toBe('Renamed between reads')
  expect(changed.boardDigest).not.toBe(first.boardDigest)

  // This idle card sits behind 30 working sessions even after desktop pins it.
  setPinned(h.deps.db, sessionRefKey(parent.provider, parent.nativeRef!), true)
  const all = await h.send({ action: 'read', trackBoard: true }) as Board
  expect(all.cards.some(card => card.session === last.cards[0]!.session)).toBe(false)
  const pinned = await h.send({ action: 'read', trackBoard: true, pinnedOnly: true }) as Board
  expect(pinned).toMatchObject({ pinnedOnly: true, more: false, cards: [{ session: last.cards[0]!.session, pinned: true }] })
  expect(pinned.cards).toHaveLength(1)

  for (const { run } of listBoardRuns(h.deps.db)) {
    const key = sessionRefKey(run.provider, run.nativeRef!)
    setPinned(h.deps.db, run.id === child.id ? childPinKey(key) : key, true)
  }
  const pinnedFirst = await h.send({ action: 'read', trackBoard: true, pinnedOnly: true }) as Board
  const pinnedLast = await h.send({ action: 'read', trackBoard: true, pinnedOnly: true, offset: 30 }) as Board
  expect(pinnedFirst).toMatchObject({ more: true })
  expect(pinnedLast).toMatchObject({ more: false, boardDigest: pinnedFirst.boardDigest })
  expect(new Set([...pinnedFirst.cards, ...pinnedLast.cards].map(card => card.session)).size).toBe(31)
})

it('resolves and marks viewing only for a card still eligible for Home', async () => {
  const h = await setup()
  const id = h.page.cards[0]!.session
  const alerts = mobileAlerts(h.deps, 'phone')
  const key = JSON.parse(alerts.summary().explore).items[0].key
  const request = { session: key, id }
  expect(alerts.foreground(request).session).toBe(id)
  expect(JSON.parse(alerts.foreground(request).explore).viewing).toBe(key)

  const expectUnavailable = () => {
    const result = alerts.foreground(request)
    expect(result.session).toBeUndefined()
    expect(JSON.parse(result.explore).viewing).toBeUndefined()
    expect(JSON.parse(result.explore).items).not.toContainEqual(expect.objectContaining({ key }))
  }
  h.hidden.add('claude')
  expectUnavailable()
  h.hidden.delete('claude')
  setRunDone(h.deps.db, h.runId, true)
  expectUnavailable()
  setRunDone(h.deps.db, h.runId, false)
  setNativeRef(h.deps.db, h.runId, 'replacement')
  expectUnavailable()
})

async function completionSetup() {
  const h = await setup()
  const { db } = h.deps
  const projection = boardProjection(db, () => ({}))
  const save = vi.fn<NonNullable<Parameters<typeof mobileHome>[0]['saveSessionDone']>>((refs, done) => {
    transaction(db, () => {
      for (const ref of refs) {
        if (setSessionDone(db, ref, done) === null) throw new Error('Unknown session')
      }
    })
    projection.changed({ kind: 'sessions', runIds: refs.map(ref => ref.id) })
  })
  const deps = { ...h.deps, displayBoard: projection, saveSessionDone: save }
  const connect = () => mobileHome(deps, 'phone', () => active)
  let active = true
  const handle = connect()
  const send = (input: object) => handle('phone', input)
  const card = async (id: string, pinnedOnly = false) => (await send({ action: 'read', includeDone: true, pinnedOnly }) as Board)
    .cards.find(card => card.session.startsWith(id + ':'))!
  const state = (id: string) => runDoneMark(db, getRun(db, id)!)
  return { ...h, db, deps, connect, handle, send, card, state, save, projection, revoke: () => { active = false } }
}

function completionRequest(card: Board['cards'][number], choice: 'mark' | 'reopen' | 'family') {
  const completion = card.completion!
  return { action: 'sessionDone', session: card.session, completionChoice: choice,
    generation: choice === 'family' ? completion.family!.generation : completion.generation }
}

it('keeps a done pinned session and its transcript reachable, then reopens its linked checks', async () => {
  const h = await completionSetup()
  const run = getRun(h.db, h.runId)!
  const key = sessionRefKey(run.provider, run.nativeRef!)
  setPinned(h.db, key, true)
  const check = createTodo(h.db, { text: 'Review totals', by: 'for_you', origin: 'session', kind: 'check',
    source: { provider: run.provider, nativeRef: run.nativeRef! } })
  const checkState = () => h.db.prepare('SELECT state FROM todos WHERE id = ?').get(check.id)?.state
  expect((await h.card(run.id, true)).completion).toBeUndefined()
  h.controls(true)
  const card = await h.card(run.id, true)
  const read = { action: 'read', includeDone: true, session: card.session }
  const thread = await h.send(read)
  expect(thread).toMatchObject({ status: 'ok', completion: card.completion, messages: expect.any(Array) })
  const before = h.state(run.id)!.doneRevision
  const mark = completionRequest(card, 'mark')
  expect(await h.send(mark)).toEqual({ status: 'ok' })
  const done = await h.card(run.id, true)
  expect(done).toMatchObject({ session: card.session, pinned: true, section: 'Recent · Idle', completion: { done: true } })
  expect(checkState()).toBe('done')
  const legacy = await h.send({ action: 'read', pinnedOnly: true }) as Board
  expect(legacy.cards).toEqual([])
  expect(await h.send({ action: 'read', session: card.session })).toEqual({ status: 'unavailable' })
  const oldSearch = await h.send({ action: 'search', text: 'Check the checkout totals' }) as { status: string; explore: string }
  expect(oldSearch.status).toBe('ok')
  expect(JSON.parse(oldSearch.explore).items).toEqual([])
  expect(mobileSummary(h.deps)).toEqual([])
  const search = await h.send({ action: 'search', includeDone: true, text: 'Check the checkout totals' }) as { status: string; explore: string }
  expect(JSON.parse(search.explore).items).toContainEqual(expect.objectContaining({ kind: 'session', session: card.session }))
  expect(await h.send({ action: 'explore', includeDone: true, session: card.session, text: 'history' })).toMatchObject({ status: 'ok' })
  expect(await h.send(read)).toMatchObject({ status: 'ok', completion: done.completion, blocked: expect.stringContaining('Reopen') })
  expect((await h.send(read))).not.toHaveProperty('controls')
  expect((await h.send(read))).not.toHaveProperty('command')
  expect(await h.send({ action: 'reply', session: card.session, id: 'message', text: 'Review again' })).toEqual({ status: 'unavailable' })
  expect(await h.send(completionRequest(done, 'reopen'))).toEqual({ status: 'ok' })
  expect(checkState()).toBe('open')
  expect(h.state(run.id)).toEqual({ doneAt: null, doneRevision: before + 2 })
  expect(await h.send(mark)).toEqual({ status: 'stale' })
  expect(h.save).toHaveBeenCalledTimes(2)
  expect(boardLayout(h.db).pinned).toEqual([key])
})

it('rejects an old phone confirmation after a new turn returns to idle', async () => {
  const h = await completionSetup()
  h.controls(true)
  const mark = completionRequest(await h.card(h.runId), 'mark')
  h.agent.emit(h.runId, { type: 'turn.started' })
  h.agent.emit(h.runId, { type: 'turn.completed' })
  const run = getRun(h.db, h.runId)!
  expect(run.status).toBe('idle')
  const check = createTodo(h.db, { text: 'Check the new result', by: 'for_you', origin: 'session', kind: 'check',
    source: { provider: run.provider, nativeRef: run.nativeRef! } })
  expect(await h.send(mark)).toEqual({ status: 'stale' })
  expect(h.save).not.toHaveBeenCalled()
  expect(h.db.prepare('SELECT state FROM todos WHERE id = ?').get(check.id)?.state).toBe('open')
  h.projection.changed({ kind: 'sessions', runIds: [h.runId] })
  expect(await h.send(completionRequest(await h.card(h.runId), 'mark'))).toEqual({ status: 'ok' })
})

it('rejects malformed, foreign, replayed, stale, disabled and revoked completion requests without writing', async () => {
  const h = await completionSetup()
  h.controls(true)
  const card = await h.card(h.runId)
  const mark = completionRequest(card, 'mark')
  expect(await h.handle('other', mark)).toEqual({ status: 'denied' })
  for (const patch of [{ id: 'extra' }, { generation: 'fake' }, { generation: '/'.repeat(43) }, { session: 'path' },
    { completionChoice: 'toggle' }, { completionChoice: null }, { refs: [{ type: 'run', id: h.runId }] }]) {
    expect(await h.send({ ...mark, ...patch })).toEqual({ status: 'denied' })
  }
  expect(await h.connect()('phone', mark)).toEqual({ status: 'stale' })
  h.hidden.add('claude')
  expect(await h.send(mark)).toEqual({ status: 'unavailable' })
  h.hidden.clear()
  setRunDone(h.db, h.runId, true)
  setRunDone(h.db, h.runId, false)
  expect(await h.send(mark)).toEqual({ status: 'stale' })
  const run = getRun(h.db, h.runId)!
  const fresh = { ...mark, generation: (await h.send({ action: 'read', includeDone: true, session: card.session }) as
    { completion: { generation: string } }).completion.generation }
  h.controls(false)
  expect(await h.send(fresh)).toEqual({ status: 'denied' })
  expect(await h.send({ action: 'sessionDoneOptions', session: card.session })).toEqual({ status: 'denied' })
  h.controls(true)
  expect(await h.send(fresh)).toEqual({ status: 'stale' })
  setNativeRef(h.db, run.id, 'replacement')
  expect(await h.send(fresh)).toEqual({ status: 'unavailable' })
  h.revoke()
  expect(await h.send(fresh)).toEqual({ status: 'denied' })
  expect(h.save).not.toHaveBeenCalled()
})

it('supports parent-only, side-only and exact family completion without stopping live work or changing unrelated sessions', async () => {
  const h = await completionSetup()
  h.controls(true)
  const parent = getRun(h.db, h.runId)!
  const parentRef = sessionRefKey(parent.provider, parent.nativeRef!)
  const add = (nativeRef: string, provider: CliProvider, family = true) => createRun(h.db, {
    instruction: nativeRef, nativeRef, provider, folder: h.root, status: 'running', permissionProfile: 'auto',
    model: 'fixture', effort: null, parentRef: family ? parentRef : null,
  })
  const side = await h.deps.supervisor.startRun('codex', { text: 'Running side session', images: [] }, { folder: h.root, parentRef })
  const hidden = add('hidden-side', 'gemini')
  const other = add('group-neighbor', 'codex', false)
  setPinned(h.db, childPinKey(sessionRefKey(side.provider, side.nativeRef!)), true)
  const group = makeGroup(h.db, [parentRef, sessionRefKey(other.provider, other.nativeRef!)], 'Fixture group')
  setPinned(h.db, groupCardKey(group.id), true)
  h.hidden.add('gemini')
  const parentCard = await h.card(parent.id, true)
  expect(await h.send({ action: 'sessionDoneOptions', session: parentCard.session })).toEqual({
    status: 'ok', completion: parentCard.completion,
  })
  expect(parentCard.completion?.family?.sideCount).toBe(1)
  expect(await h.send(completionRequest(parentCard, 'mark'))).toEqual({ status: 'ok' })
  expect(h.state(parent.id)?.doneAt).not.toBeNull()
  expect(h.state(side.id)?.doneAt).toBeNull()
  expect((await h.card(side.id, true)).parent).toBe(parentCard.session)
  expect(await h.send(completionRequest(parentCard, 'family'))).toEqual({ status: 'stale' })

  const doneParent = await h.card(parent.id, true)
  const pinnedSide = await h.card(side.id, true)
  expect(pinnedSide.completion?.family).toBeUndefined()
  expect(await h.send(completionRequest(pinnedSide, 'mark'))).toEqual({ status: 'ok' })
  expect(getRun(h.db, side.id)?.status).toBe('running')
  expect(await h.send(completionRequest(doneParent, 'family'))).toEqual({ status: 'stale' })
  expect(await h.send(completionRequest(await h.card(side.id, true), 'reopen'))).toEqual({ status: 'ok' })
  const review = completionRequest(await h.card(parent.id, true), 'family')
  const arrival = add('arriving-side', 'codex')
  h.projection.changed({ kind: 'sessions', runIds: [arrival.id] })
  expect(await h.send(review)).toEqual({ status: 'stale' })
  expect(h.state(side.id)?.doneAt).toBeNull()

  const updated = await h.card(parent.id, true)
  expect(updated.completion?.family?.sideCount).toBe(2)
  expect(await h.send(completionRequest(updated, 'family'))).toEqual({ status: 'ok' })
  expect(h.save.mock.lastCall?.[0].map(ref => ref.id).sort()).toEqual([side.id, arrival.id].sort())
  expect(h.save.mock.lastCall?.[1]).toBe(true)
  expect(h.state(hidden.id)?.doneAt).toBeNull()
  expect(h.state(other.id)?.doneAt).toBeNull()
  expect(getRun(h.db, arrival.id)?.status).toBe('running')
  expect(h.codex.callsOf('interrupt')).toEqual([])
  expect(h.codex.callsOf('stop')).toEqual([])

  h.controls(false)
  const remaining = await h.send({ action: 'read' }) as Board
  expect(remaining.cards.map(card => card.session.split(':')[0])).toEqual([other.id])
  expect(await h.send({ action: 'read', includeDone: true, session: parentCard.session })).toEqual({ status: 'unavailable' })
})

it('lets a new turn outlive a done mark, just like the desktop board', async () => {
  const h = await completionSetup()
  h.controls(true)
  const run = getRun(h.db, h.runId)!
  setRunDone(h.db, run.id, true, Date.parse(run.startedAt) - 1)
  h.projection.changed({ kind: 'sessions', runIds: [run.id] })
  const card = await h.card(run.id)
  expect(card.completion?.done).toBe(false)
  expect(mobileSummary(h.deps).map(item => item.session)).toContain(card.session)
  const board = await h.send({ action: 'read', includeDone: true }) as Board
  expect(board.projects).toEqual(h.page.projects)
  expect(await h.send({ action: 'read' })).toMatchObject({ projects: h.page.projects })
  const thread = await h.send({ action: 'read', includeDone: true, session: card.session })
  expect(thread).toMatchObject({ status: 'ok', completion: { done: false } })
  expect(await h.send(completionRequest(card, 'mark'))).toEqual({ status: 'ok' })
  expect((await h.card(run.id)).completion?.done).toBe(true)
})


function seedPhoneBoard(db: Parameters<typeof boardProjection>[0], folder: string, count: number, at: number) {
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
    INSERT INTO runs (id, provider, folder, permission_profile, instruction, native_ref, status, started_at, last_event_at, done_at)
    SELECT 'card-' || i, 'codex', ?, 'auto', 'Example ' || i, 'ref-' || i, 'idle', ? + i, ? + i,
      CASE WHEN i % 10 = 0 THEN NULL ELSE ? + i END FROM n`).run(count, folder, at, at, at)
}

it('places and formats 600 cards once across 20 offsets, and patches only one changed row', async () => {
  const h = await setup()
  const { db } = h.deps
  db.prepare("UPDATE runs SET permission_profile = 'full' WHERE id = ?").run(h.runId)
  seedPhoneBoard(db, h.root, 600, Date.now() - 10_000)
  const projection = boardProjection(db, () => ({}))
  const deps = { ...h.deps, displayBoard: projection, saveSessionDone: () => {} }
  h.controls(true)
  const home = mobileHome(deps, 'phone', () => true)
  const placements = vi.spyOn(sharedBoard, 'boardFamilies')
  const ownership = vi.spyOn(sessions, 'heldOnBoard')
  const serialized = vi.spyOn(JSON, 'stringify')
  onTestFinished(() => { placements.mockRestore(); ownership.mockRestore(); serialized.mockRestore() })
  const cardWrites = () => serialized.mock.calls.filter(([value]) =>
    value && typeof value === 'object' && 'session' in value && 'section' in value).length
  const blocks = () => serialized.mock.calls.filter(([value]) => Array.isArray(value) &&
    typeof value[0] === 'string' && value[0].startsWith('{"session":')).length
  const prefixTails = () => serialized.mock.calls.flatMap(([value]) => Array.isArray(value) && value.length === 3 &&
    typeof value[0] === 'string' && Array.isArray(value[1]) && Array.isArray(value[2]) ? [value[2].length] : [])
  const read = (offset = 0) => home('phone', { action: 'read', trackBoard: true, includeDone: true, offset }) as Promise<Board>
  const pages: Board[] = []
  for (let i = 0; i < 20; i++) pages.push(await read(i * 30))
  expect(pages.every(page => page.status === 'ok' && page.boardDigest === pages[0]!.boardDigest)).toBe(true)
  expect(new Set(pages.flatMap(page => page.cards.map(card => card.session))).size).toBe(600)
  expect(placements).toHaveBeenCalledTimes(1)
  expect(ownership).toHaveBeenCalledTimes(600)
  expect(cardWrites()).toBe(600)
  expect(prefixTails()).toEqual(pages.map((_, i) => (i + 1) * 30 % 64))
  expect(blocks()).toBe(10)

  for (const spy of [placements, ownership, serialized]) spy.mockClear()
  projection.changed({ kind: 'outside', outsideIds: ['unrelated-outside'] })
  const last = await read(570)
  expect(last.more).toBe(false)
  expect(last.cards.at(-1)?.title).toBe('Example 1')
  expect(placements).not.toHaveBeenCalled()
  expect(ownership).not.toHaveBeenCalled()
  expect(cardWrites()).toBe(0)
  expect(prefixTails()).toEqual([])

  renameInOrbit(db, 'codex', 'ref-1', 'Updated last card')
  projection.changed({ kind: 'sessions', runIds: ['card-1'] })
  expect((await read(570)).cards.at(-1)?.title).toBe('Updated last card')
  expect(ownership).toHaveBeenCalledTimes(1)
  expect(cardWrites()).toBe(1)
  expect(prefixTails()).toEqual([600 % 64])
  expect(blocks()).toBe(1)
  const refreshed = await home('phone', {
    action: 'read', trackBoard: true, includeDone: true, prefixLength: 240, prefixDigest: pages[7]!.prefixDigest,
  }) as Board
  expect(refreshed).toMatchObject({ prefixUnchanged: true, prefixMore: true, prefixDigest: pages[0]!.prefixDigest })
  expect(refreshed.boardDigest).not.toBe(pages[0]!.boardDigest)

  serialized.mockClear()
  renameInOrbit(db, 'codex', 'ref-600', 'Updated first card')
  projection.changed({ kind: 'sessions', runIds: ['card-600'] })
  const changed = await home('phone', {
    action: 'read', trackBoard: true, includeDone: true, prefixLength: 600, prefixDigest: pages.at(-1)!.prefixDigest,
  }) as Board
  expect(changed.prefixUnchanged).toBeUndefined()
  expect(changed.cards[0]?.title).toBe('Updated first card')
  expect(prefixTails()).toEqual([600 % 64, 30])
  await read()
  expect(prefixTails()).toEqual([600 % 64, 30])
  await read(30)
  expect(prefixTails()).toEqual([600 % 64, 30, 60])
  expect(blocks()).toBe(1)

  h.controls(false)
  h.controls(true)
  for (const spy of [placements, ownership, serialized]) spy.mockClear()
  expect((await read(570)).cards.at(-1)?.title).toBe('Updated last card')
  expect(placements).toHaveBeenCalledTimes(1)
  expect(cardWrites()).toBe(600)
})

it('validates the actual returned prefix through variable byte limits and updates its More flag', async () => {
  const h = await setup()
  const { db } = h.deps
  seedPhoneBoard(db, h.root, 45, Date.now() - 10_000)
  const save = { saveSessionDone: () => {} }
  h.controls(true)
  const projection = boardProjection(db, () => ({}))
  const request = { action: 'read', trackBoard: true, includeDone: true }
  const home = mobileHome({ ...h.deps, ...save, displayBoard: projection }, 'phone', () => true)
  const issue = (ref: number, id: number, count: number) => {
    const created = Array.from({ length: count }, (_, i) => ({
      at: 1, createdAt: i, ticket: { id: `APP-${id + i}`, url: `https://linear.app/sample/issue/APP-${id + i}`,
        title: 'Example', status: 'Started', statusType: 'started' as const, updatedAt: null, description: null },
    }))
    tickets.recordTickets(db, 'codex', 'ref-' + ref, { created, seen: [] }, 1)
  }
  for (let id = 1; id <= 45; id++) {
    setPinned(db, 'codex:ref-' + id, true)
    issue(id, 1000 + id * 200, 150)
  }
  for (const pinnedOnly of [true, false]) {
    const base = { ...request, pinnedOnly }
    const read = (extra: object = {}) => home('phone', { ...base, ...extra }) as Promise<Board>
    const fresh = mobileHome({ ...h.deps, ...save }, 'phone', () => true)
    let offset = 0
    const cards: Board['cards'] = []
    let prefix: { prefixLength: number; prefixDigest?: string } | undefined
    while (true) {
      const page = await read({ offset })
      const reference = await fresh('phone', { ...base, offset }) as Board
      const omitNonce = (rows: Board['cards']) => rows.map(card => ({ ...card, completion: card.completion?.done }))
      expect(omitNonce(page.cards)).toEqual(omitNonce(reference.cards))
      expect(page.cards.length).toBeLessThan(30)
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(64_000)
      cards.push(...page.cards)
      offset += page.cards.length
      if (!prefix && offset > 18 && page.more) prefix = { prefixLength: offset, prefixDigest: page.prefixDigest }
      if (!page.more) break
    }
    expect(new Set(cards.map(card => card.session)).size).toBe(pinnedOnly ? 45 : 46)
    expect(prefix).toBeDefined()
    const old = await read(prefix)
    expect(old).toMatchObject({ prefixUnchanged: true, prefixMore: true })
    expect(old.prefixDigest).not.toBe(prefix!.prefixDigest)
    expect(await read({ trackBoard: false })).not.toHaveProperty('prefixDigest', expect.any(String))

    // A change to a badge in Previous work (inside the ordinary view's tail)
    // or older idle pinned work (inside the pinned view's tail) needs no refill.
    const tail = cards.at(-1)!
    const tailRef = Number(tail.title.slice('Example '.length))
    if (!Number.isNaN(tailRef) && tailRef > 0) {
      const id = 'APP-' + (1000 + tailRef * 200)
      const previous = pinnedOnly ? 'completed' : 'unstarted'
      tickets.applyTicketStates(db, [id], [{ id, status: previous, statusType: previous }], 2)
      const below = await read(prefix)
      expect(below).toMatchObject({ prefixUnchanged: true, prefixMore: true })
      expect(below.boardDigest).not.toBe(old.boardDigest)
    }
    const first = cards.find(card => card.title.startsWith('Example '))!
    const id = 'APP-' + (1000 + Number(first.title.slice('Example '.length)) * 200)
    const inside = pinnedOnly ? 'completed' : 'unstarted'
    tickets.applyTicketStates(db, [id], [{ id, status: inside, statusType: inside }], 3)
    expect((await read(prefix)).prefixUnchanged).toBeUndefined()
  }
})

it('reuses search metadata and eligibility until the view changes and checks access on every hit', async () => {
  const h = await setup()
  const { db } = h.deps
  seedPhoneBoard(db, h.root, 180, Date.now() - 10_000)
  const projection = boardProjection(db, () => ({}))
  h.controls(true)
  let active = true
  const home = mobileHome({ ...h.deps, displayBoard: projection }, 'phone', () => active)
  const request = { action: 'search', text: 'needle' }
  const read = (generation?: string) => home('phone', { ...request, ...(generation && { generation }) })
  const empty = { status: 'ok', explore: '{"items":[]}' }
  const search = vi.spyOn(explore, 'mobileSearch').mockReturnValue(empty)
  const ownership = vi.spyOn(sessions, 'heldOnBoard')
  const sql = vi.spyOn(StatementSync.prototype, 'all')
  onTestFinished(() => { search.mockRestore(); ownership.mockRestore(); sql.mockRestore() })
  await read()
  const initial = search.mock.calls[0]![1]
  expect(initial).toHaveLength(19)
  expect(ownership).toHaveBeenCalledTimes(19)
  ownership.mockClear()
  sql.mockClear()
  for (let i = 0; i < 6; i++) await read('continuation')
  expect(search.mock.calls).toHaveLength(7)
  expect(search.mock.calls.every(([, metadata]) => metadata === initial)).toBe(true)
  expect(ownership).not.toHaveBeenCalled()
  expect(sql).not.toHaveBeenCalled()

  renameInOrbit(db, 'codex', 'ref-10', 'New title')
  projection.changed({ kind: 'sessions', runIds: ['card-10'] })
  await read('continuation')
  const metadata = search.mock.calls.at(-1)![1]
  expect(metadata).not.toBe(initial)
  expect(metadata.find(session => session.id === 'card-10')?.title).toBe('New title')
  expect(ownership).toHaveBeenCalledTimes(1)
  const removed = metadata.find(session => session.id === 'card-10')!.session
  const outdated = { status: 'ok', explore: JSON.stringify({ items: [{ session: removed }] }) }
  search.mockReturnValue(outdated)
  const terminal = vi.spyOn(h.deps.supervisor, 'terminalHolds').mockImplementation(id => id === 'card-10')
  onTestFinished(() => { terminal.mockRestore() })
  expect(await read('continuation')).toEqual({ status: 'stale' })
  const calls = search.mock.calls.length
  active = false
  expect(await read('continuation')).toEqual({ status: 'denied' })
  expect(await home('other-phone', request)).toEqual({ status: 'denied' })
  expect(search).toHaveBeenCalledTimes(calls)
})


it('refreshes pagination, palette and layout while keeping a matching first page', async () => {
  const h = await setup()
  const { db } = h.deps
  const clock = vi.spyOn(Date, 'now')
  const now = Date.now()
  clock.mockReturnValue(now)
  onTestFinished(() => clock.mockRestore())
  seedPhoneBoard(db, h.root, 320, now - 10_000)
  const projection = boardProjection(db, () => ({}))
  const home = mobileHome({ ...h.deps, displayBoard: projection }, 'phone', () => true)
  const read = (extra: object = {}) => home('phone', { action: 'read', trackBoard: true, ...extra }) as Promise<Board>
  const first = await read()
  const prefix = { prefixLength: first.cards.length, prefixDigest: first.prefixDigest }
  expect(first).toMatchObject({ more: true })
  const suffix = await read({ offset: first.cards.length })
  for (const card of suffix.cards) setRunDone(db, card.session.split(':')[0]!, true)
  projection.changed({ kind: 'sessions', runIds: suffix.cards.map(card => card.session.split(':')[0]!) })
  setSetting(db, APPEARANCE_KEY, '{"color":"nord"}')
  const shorter = await read(prefix)
  expect(shorter).toMatchObject({ cards: first.cards, prefixUnchanged: true, prefixMore: false, more: false, theme: { id: 'nord' } })
  expect(shorter.boardDigest).not.toBe(first.boardDigest)

  const top = first.cards[0]!
  const topId = top.session.split(':')[0]!
  const made = getRun(db, topId)!
  setPinned(db, sessionRefKey(made.provider, made.nativeRef!), true)
  expect(await read(prefix)).toMatchObject({ cards: [expect.objectContaining({ pinned: true }), ...first.cards.slice(1)] })
  expect((await read(prefix)).prefixUnchanged).toBeUndefined()

  const parent = getRun(db, first.cards[1]!.session.split(':')[0]!)!
  db.prepare('UPDATE runs SET parent_ref = ? WHERE id = ?').run(sessionRefKey(parent.provider, parent.nativeRef!), topId)
  projection.changed({ kind: 'sessions', runIds: [topId] })
  expect((await read()).cards.find(card => card.session === top.session)).toMatchObject({ parent: first.cards[1]!.session })
  const holder = vi.spyOn(h.deps.supervisor, 'boardHolders').mockReturnValue({ terminals: new Set([topId]), codex: new Set() })
  onTestFinished(() => holder.mockRestore())
  expect((await read()).cards.some(card => card.session === top.session)).toBe(false)
  holder.mockReturnValue({ terminals: new Set(), codex: new Set() })
  expect((await read()).cards.some(card => card.session === top.session)).toBe(true)

  h.hidden.add('codex')
  expect((await read()).cards.every(card => card.provider !== 'codex')).toBe(true)
  h.hidden.delete('codex')
  clock.mockReturnValue(now + RECENT_MS)
  expect((await read()).cards.find(card => !card.pinned)?.section).toBe('Previous work')
  clock.mockReturnValue(now + PREVIOUS_MS)
  expect((await read()).cards.every(card => card.pinned)).toBe(true)
})
