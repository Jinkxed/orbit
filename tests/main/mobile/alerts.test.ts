// @vitest-environment node
import { createHash } from 'node:crypto'
import { StatementSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { boardProjection } from '../../../src/main/boardProjection'
import { mobileAlerts } from '../../../src/main/mobile/alerts'
import { mobileSummary } from '../../../src/main/mobile/home'
import { appendEvent, createRun, getRun, setRunStatus } from '../../../src/main/store/runs'
import { pilot } from './host'

const hex = /^[0-9a-f]{64}$/

async function setup() {
  const h = await pilot()
  onTestFinished(h.dispose)
  const deps = { ...h.deps, claude: { currentRequest: () => undefined } }
  const alerts = mobileAlerts(deps, 'phone')
  return { ...h, deps, alerts, read: () => JSON.parse(alerts.summary().explore) }
}

it('returns only opaque status and keeps foreground links compatible and scoped to the original peer', async () => {
  const h = await setup()
  const [{ session }] = mobileSummary(h.deps)
  const run = getRun(h.deps.db, h.runId)!
  const { explore } = h.alerts.summary()
  const summary = JSON.parse(explore)
  const item = { key: expect.stringMatching(hex), state: 'idle', event: expect.stringMatching(hex),
    at: expect.any(Number) }
  expect(summary).toEqual({
    working: 0, needsYou: 0, completed: 1, failed: 0, items: [item],
    available: false, registeredDevice: false, registeredActivity: false, failedPush: false,
  })
  for (const privateValue of [session, run.id, run.folder, run.nativeRef!, run.title, 'Two checks failed']) {
    expect(explore).not.toContain(privateValue)
  }
  const key = createHash('sha256').update(JSON.stringify(['phone', session])).digest('hex')
  expect(summary.items[0].key).toBe(key)
  const foreground = h.alerts.foreground({ session: key, id: session })
  expect(foreground.session).toBe(session)
  expect(JSON.parse(foreground.explore)).toEqual({ ...summary, viewing: key })
  const other = mobileAlerts(h.deps, 'another phone')
  expect(other.foreground({ session: key }).session).toBeUndefined()
  expect(JSON.parse(other.summary().explore).items[0].key).not.toBe(key)
  expect(mobileAlerts(h.deps, 'phone').summary()).toEqual(h.alerts.summary())
})

it('advances events across an unseen complete turn and consecutive questions', async () => {
  const h = await setup()
  const initial = h.read().items[0]
  h.agent.emit(h.runId, { type: 'turn.started' })
  h.agent.emit(h.runId, { type: 'turn.completed' })
  const completed = h.read().items[0]
  expect(completed).toMatchObject({ key: initial.key, state: 'idle' })
  expect(completed.event).not.toBe(initial.event)

  const question = (providerRequestId: string) => ({ type: 'request.opened' as const, kind: 'question' as const,
    prompt: { text: 'Private question' }, providerRequestId })
  h.agent.emit(h.runId, question('first-question'))
  const first = h.read().items[0]
  expect(first).toMatchObject({ key: initial.key, state: 'needsYou' })
  h.agent.emit(h.runId, { type: 'request.closed', providerRequestId: 'first-question' })
  h.agent.emit(h.runId, question('second-question'))
  const second = h.read().items[0]
  expect(second).toMatchObject({ key: initial.key, state: 'needsYou' })
  expect(second.event).not.toBe(first.event)
  h.agent.emit(h.runId, { type: 'heartbeat' })
  expect(h.read().items[0]).toEqual(second)
  expect(h.alerts.summary().explore).not.toMatch(/Private question|first-question|second-question/)
})

it('uses the first completion time per turn and distinguishes later turns between samples', async () => {
  const h = await setup()
  const { db } = h.deps
  const clock = vi.spyOn(Date, 'now')
  try {
    clock.mockReturnValue(1_765_000_000_111)
    h.agent.emit(h.runId, { type: 'turn.started' })
    h.agent.emit(h.runId, { type: 'turn.completed' })
    const completed = h.read().items[0]
    expect(completed).toMatchObject({ state: 'idle', at: 1_765_000_000_111 })

    clock.mockReturnValue(1_765_000_000_222)
    h.agent.emit(h.runId, { type: 'turn.completed' })
    expect(h.read().items[0]).toEqual(completed)

    // A new send also identifies a turn if it ends before a provider start is stored.
    clock.mockReturnValue(1_765_000_000_333)
    appendEvent(db, h.runId, { type: 'message', role: 'user', text: 'Private send', final: true })
    h.agent.emit(h.runId, { type: 'turn.completed' })
    h.agent.emit(h.runId, { type: 'turn.started' })
    h.agent.emit(h.runId, { type: 'turn.completed' })
    const later = h.read().items[0]
    expect(later).toMatchObject({ key: completed.key, state: 'idle', at: 1_765_000_000_333 })
    expect(later.event).not.toBe(completed.event)

    appendEvent(db, h.runId, { type: 'message', role: 'user', text: 'Private send again', final: true })
    h.agent.emit(h.runId, { type: 'turn.completed' })
    expect(h.read().items[0]).toMatchObject({ key: completed.key, at: later.at })
    expect(h.read().items[0].event).not.toBe(later.event)
  } finally { clock.mockRestore() }
})

it('reports actual replay times on unseen terminal cards and omits unknown replay times', async () => {
  const h = await setup()
  const actual = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
  h.agent.emit(h.runId, { type: 'turn.started', replayed: true })
  h.agent.emit(h.runId, { type: 'turn.completed', completedAt: actual, replayed: true })
  expect(h.read().items[0]).toMatchObject({ state: 'idle', at: Date.parse(actual) })
  h.agent.emit(h.runId, { type: 'turn.started', replayed: true })
  h.agent.emit(h.runId, { type: 'turn.completed', replayed: true })
  expect(h.read().items[0]).not.toHaveProperty('at')
  h.agent.emit(h.runId, { type: 'turn.started', replayed: true })
  h.agent.emit(h.runId, { type: 'run.failed', completedAt: actual, message: 'Private failure', replayed: true })
  expect(h.read().items[0]).toMatchObject({ state: 'failed', at: Date.parse(actual) })
  expect(h.alerts.summary().explore).not.toContain('Private failure')

  const { db } = h.deps
  setRunStatus(db, h.runId, 'running', { allowTerminal: true })
  h.agent.emit(h.runId, { type: 'turn.started', replayed: true })
  h.agent.emit(h.runId, { type: 'run.failed', message: 'Private failure without time', replayed: true })
  expect(h.read().items[0]).toMatchObject({ state: 'failed' })
  expect(h.read().items[0]).not.toHaveProperty('at')
  setRunStatus(db, h.runId, 'running', { allowTerminal: true })
  h.agent.emit(h.runId, { type: 'turn.started' })
  setRunStatus(db, h.runId, 'failed')
  expect(h.read().items[0]).toMatchObject({ state: 'failed', at: Date.parse(getRun(db, h.runId)!.endedAt!) })
})

it('advances for a new request or turn without re-alerting when one of two requests closes', async () => {
  const h = await setup()
  const open = (providerRequestId: string) => h.agent.emit(h.runId,
    { type: 'request.opened', kind: 'approval', prompt: {}, providerRequestId })
  const close = (providerRequestId: string) => h.agent.emit(h.runId, { type: 'request.closed', providerRequestId })
  h.agent.emit(h.runId, { type: 'turn.started' })
  open('old')
  const first = h.read().items[0]
  open('transient')
  close('transient')
  expect(h.read().items[0]).toEqual(first)
  open('new')
  const both = h.read().items[0]
  expect(both).toMatchObject({ key: first.key, state: 'needsYou' })
  expect(both.event).not.toBe(first.event)
  open('old')
  expect(h.read().items[0]).toEqual(both)
  close('new')
  expect(h.read().items[0]).toEqual(both)
  h.agent.emit(h.runId, { type: 'turn.started' })
  expect(h.read().items[0]).toMatchObject({ key: first.key, state: 'needsYou' })
  expect(h.read().items[0].event).not.toBe(both.event)
})

it('caps item count and reply size while counting every eligible card and keeping active cards visible', async () => {
  const h = await setup()
  const { db } = h.deps
  const card = (nativeRef: string, status: 'running' | 'idle' | 'failed') => createRun(db, {
    instruction: 'Private '.repeat(1000), provider: 'claude', model: 'test', effort: null,
    fast: false, permissionProfile: 'auto', folder: h.root, nativeRef, status,
  })
  const busy = card('active', 'running')
  db.prepare('UPDATE runs SET last_event_at = 1 WHERE id = ?').run(busy.id)
  const failed = card('failed', 'failed')
  appendEvent(db, failed.id, { type: 'run.failed', message: 'Private failure' })
  for (let i = 0; i < 201; i++) {
    const ended = card('idle-' + i, 'idle')
    appendEvent(db, ended.id, { type: 'turn.completed' })
  }
  const session = mobileSummary(h.deps).find(card => card.session.startsWith(busy.id + ':'))!.session
  const result = h.alerts.foreground({ id: session })
  const { items, viewing, ...counts } = JSON.parse(result.explore)
  expect(counts).toMatchObject({ working: 1, needsYou: 0, completed: 202, failed: 1 })
  expect(items).toHaveLength(200)
  expect(items[0]).toMatchObject({ key: viewing, state: 'working' })
  expect(items.slice(1).every((item: { at?: number }) => typeof item.at === 'number')).toBe(true)
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(64 * 1024)
})


it('reads only the changed event or newly selected item across foreground and background samples', async () => {
  const h = await setup()
  const { db } = h.deps
  // The replay below targets the first alert. Keep every filler older even if setup yielded.
  const at = Date.parse(getRun(db, h.runId)!.startedAt)
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 210)
    INSERT INTO runs(id, instruction, provider, native_ref, status, folder, permission_profile, started_at)
    SELECT 'sample-' || i, 'Example', 'codex', 'ref-' || i, 'idle', ?, 'auto', ? - i FROM n`).run(h.root, at)
  const projection = boardProjection(db, () => ({}))
  let revision = 1
  const deps = { ...h.deps, displayBoard: projection, controlRevision: () => revision }
  const alerts = mobileAlerts(deps, 'phone')
  const foreground = JSON.parse(alerts.foreground({}).explore)
  expect(foreground).toMatchObject({ completed: 211 })
  expect(foreground.items).toHaveLength(200)

  const get = vi.spyOn(StatementSync.prototype, 'get')
  const all = vi.spyOn(StatementSync.prototype, 'all')
  onTestFinished(() => { get.mockRestore(); all.mockRestore() })
  const reads = () => {
    const kinds = [...get.mock.contexts, ...all.mock.contexts].map(s => (s as StatementSync).sourceSQL)
    return {
      turns: kinds.filter(sql => sql.includes('AS started FROM events')).length,
      ends: kinds.filter(sql => sql.includes("json_extract(payload, '$.completedAt')")).length,
      requests: kinds.filter(sql => sql.includes("SELECT id, created_at FROM pending_requests")).length,
    }
  }
  const clear = () => { get.mockClear(); all.mockClear() }
  expect(JSON.parse(alerts.summary().explore)).toEqual(foreground)
  expect(reads()).toEqual({ turns: 0, ends: 0, requests: 0 })

  h.agent.emit(h.runId, { type: 'turn.started', replayed: true })
  h.agent.emit(h.runId, { type: 'turn.completed', replayed: true })
  projection.changed({ kind: 'sessions', runIds: [h.runId] })
  clear()
  const replay = JSON.parse(alerts.summary().explore)
  expect(reads()).toEqual({ turns: 1, ends: 1, requests: 0 })
  const completed = replay.items.find((item: { key: string }) => item.key === foreground.items[0].key)
  expect(completed).not.toHaveProperty('at')
  expect(completed.event).not.toBe(foreground.items[0].event)

  setRunStatus(db, h.runId, 'interrupted')
  projection.changed({ kind: 'sessions', runIds: [h.runId] })
  clear()
  const interrupted = JSON.parse(alerts.summary().explore)
  expect(interrupted).toMatchObject({ failed: 1, completed: 210 })
  expect(interrupted.items).toContainEqual({ key: completed.key, state: 'failed', event: expect.stringMatching(hex) })
  expect(reads()).toEqual({ turns: 1, ends: 0, requests: 0 })

  const hold = vi.spyOn(h.deps.supervisor, 'boardHolders').mockReturnValue({ terminals: new Set([h.runId]), codex: new Set() })
  onTestFinished(() => { hold.mockRestore() })
  clear()
  const after = alerts.foreground({ session: completed.key })
  expect(after.session).toBeUndefined()
  const summary = JSON.parse(after.explore)
  expect(summary).toMatchObject({ failed: 0, completed: 210 })
  expect(summary.items).toHaveLength(200)
  expect(summary.items).not.toContainEqual(expect.objectContaining({ key: completed.key }))
  expect(reads()).toEqual({ turns: 1, ends: 1, requests: 0 })
  expect(JSON.parse(mobileAlerts(deps, 'phone').summary().explore)).toEqual(summary)

  revision++
  clear()
  expect(JSON.parse(alerts.summary().explore)).toEqual(summary)
  expect(reads()).toEqual({ turns: 200, ends: 200, requests: 0 })
})
