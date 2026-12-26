// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dbPath } from '../../src/main/paths'
import { FakeAdapter } from '../../src/main/providers/fake'
import { openDb } from '../../src/main/store/db'
import { getPending, getRun, listEventsForRun } from '../../src/main/store/runs'
import { RunSupervisor } from '../../src/main/supervisor'
import { RequestGoneError } from '../../src/main/providers/types'
import { msg } from './helpers'

let root: string
let db: DatabaseSync
let claude: FakeAdapter
let codex: FakeAdapter
let broadcasts: number
let sup: RunSupervisor

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-test-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  claude = new FakeAdapter('claude')
  codex = new FakeAdapter('codex')
  broadcasts = 0
  sup = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => broadcasts++)
})
afterEach(() => {
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** Every request of the run, whatever its state, oldest first: read straight from the table, so a lost or extra row shows. */
const pendingOf = (runId: string) =>
  (db.prepare('SELECT id FROM pending_requests WHERE run_id = ? ORDER BY created_at, rowid').all(runId) as { id: string }[]).map((r) => getPending(db, r.id)!)
/** Whether the run's turn runs, and how many requests wait on Chad: what its card and thread show. */
const state = (runId: string) => ({ running: getRun(db, runId)!.status === 'running', open: pendingOf(runId).filter((p) => p.state === 'open').length })
const createdAt = (id: string) => (db.prepare('SELECT created_at AS at FROM pending_requests WHERE id = ?').get(id) as { at: number }).at

describe('pending requests', () => {
  it('request.opened opens a request on the run and broadcasts', async () => {
    const run = await sup.startRun('codex', msg('Run the tests'), { folder: root })
    expect(state(run.id)).toEqual({ running: true, open: 0 })
    broadcasts = 0
    codex.emit(run.id, {
      type: 'request.opened',
      providerRequestId: '7',
      kind: 'approval',
      prompt: { method: 'item/commandExecution/requestApproval', params: { command: 'npm test' } },
    })
    expect(state(run.id)).toEqual({ running: true, open: 1 })
    expect(broadcasts).toBeGreaterThan(0)
    expect(pendingOf(run.id)[0]).toMatchObject({ kind: 'approval', state: 'open', providerRequestId: '7' })
  })

  it('redelivered request.opened with same providerRequestId does not create a second row, nor touch an open one', async () => {
    const run = await sup.startRun('claude', msg('Edit it'), { folder: root })
    const opened = { type: 'request.opened', providerRequestId: 'r1', kind: 'approval', prompt: { tool_name: 'Bash' } } as const
    claude.emit(run.id, opened)
    const [first] = pendingOf(run.id)
    const at = createdAt(first!.id)
    await new Promise((r) => setTimeout(r, 5))
    claude.emit(run.id, opened)
    expect(pendingOf(run.id)).toEqual([first])
    expect(createdAt(first!.id)).toBe(at)
  })

  it('does not let a stale session decision claim a changed approval under the same provider ID', async () => {
    const run = await sup.startRun('claude', msg('Edit it'), { folder: root })
    const ask = (command: string) => claude.emit(run.id, {
      type: 'request.opened', providerRequestId: 'r1', kind: 'approval', prompt: { tool_name: 'Bash', input: { command } },
    })
    ask('pwd')
    const stale = pendingOf(run.id)[0]!
    ask('ls')
    expect(await sup.answer(stale.id, { kind: 'approval', decision: 'acceptForSession' })).toEqual({ ok: false, reason: 'not_found' })
    expect(claude.callsOf('answer')).toEqual([])
    expect(state(run.id).open).toBe(1)
  })

  it('expires persisted connector cards on a new attachment without touching unrelated pending requests', async () => {
    const run = await sup.startRun('codex', msg('Update a sample ticket'), { folder: root })
    const connector = { kind: 'approval', prompt: { connector: { tool: 'Update ticket' } } } as const
    codex.emit(run.id, { type: 'request.opened', providerRequestId: 'old-connector', ...connector })
    codex.emit(run.id, { type: 'request.opened', providerRequestId: 'old-shift-fallback', kind: 'question',
      prompt: { method: 'item/tool/requestUserInput', params: { questions: [{ id: 'mcp_tool_call_approval_old' }] } } })
    codex.emit(run.id, { type: 'request.opened', providerRequestId: 'ordinary-question', kind: 'question',
      prompt: { method: 'item/tool/requestUserInput', params: { questions: [{ id: 'ordinary' }] } } })
    const [old, fallback, ordinary] = pendingOf(run.id)
    const eventsBefore = listEventsForRun(db, run.id)
    codex.emit(run.id, { type: 'request.connectorReset' })
    expect(listEventsForRun(db, run.id)).toEqual(eventsBefore)
    codex.emit(run.id, { type: 'request.opened', providerRequestId: 'fresh-connector', ...connector })
    expect(pendingOf(run.id).map(({ state }) => state)).toEqual(['expired', 'expired', 'open', 'open'])
    expect(getPending(db, ordinary!.id)?.state).toBe('open')
    for (const stale of [old!, fallback!]) {
      expect(await sup.answer(stale.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: false, reason: 'expired' })
    }
    expect(codex.callsOf('answer')).toEqual([])
  })

  it('a request the provider asks again after its answer or expiry opens again, as new, and sends nothing', async () => {
    const run = await sup.startRun('claude', msg('Edit it'), { folder: root })
    const opened = { type: 'request.opened', providerRequestId: 'r1', kind: 'approval', prompt: { tool_name: 'Bash' } } as const
    claude.emit(run.id, opened)
    const [p] = pendingOf(run.id)
    const at = createdAt(p!.id)
    await sup.answer(p!.id, { kind: 'approval', decision: 'accept' })
    expect(pendingOf(run.id)[0]!.state).toBe('answered')
    await new Promise((r) => setTimeout(r, 5))
    // The answer never reached the provider (Orbit quit as it went), so it asks again: the turn waits on it.
    claude.emit(run.id, opened)
    const [again] = pendingOf(run.id)
    expect(again).toMatchObject({ id: p!.id, state: 'open' })
    expect(createdAt(p!.id)).toBeGreaterThan(at)
    expect(state(run.id).open).toBe(1)
    expect(claude.callsOf('answer')).toHaveLength(1)
    expect(await sup.answer(p!.id, { kind: 'approval', decision: 'decline' })).toEqual({ ok: true })
    expect(claude.callsOf('answer').at(-1)).toMatchObject({ providerRequestId: 'r1', answer: { decision: 'decline' } })

    // An expired one too (the provider closed it, then asks again).
    claude.answerError = new RequestGoneError('gone')
    claude.emit(run.id, opened)
    expect(await sup.answer(p!.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: false, reason: 'expired' })
    claude.answerError = undefined
    claude.emit(run.id, opened)
    expect(pendingOf(run.id)).toEqual([expect.objectContaining({ id: p!.id, state: 'open' })])
  })

  it('second answer returns {ok:false, reason:already_answered} and sends nothing', async () => {
    const run = await sup.startRun('claude', msg('Edit it'), { folder: root })
    claude.emit(run.id, { type: 'request.opened', providerRequestId: 'r1', kind: 'approval', prompt: { tool_name: 'Bash' } })
    const [p] = pendingOf(run.id)
    const answer = { kind: 'approval', decision: 'accept' } as const
    const first = await sup.answer(p!.id, answer)
    const second = await sup.answer(p!.id, answer)
    expect(first).toEqual({ ok: true })
    expect(second).toEqual({ ok: false, reason: 'already_answered' })
    expect(claude.callsOf('answer')).toHaveLength(1)
  })

  it('concurrent answers deliver exactly once', async () => {
    const run = await sup.startRun('codex', msg('Run it'), { folder: root })
    codex.emit(run.id, { type: 'request.opened', providerRequestId: '1', kind: 'approval', prompt: {} })
    const [p] = pendingOf(run.id)
    const a = { kind: 'approval', decision: 'decline' } as const
    const results = await Promise.all([sup.answer(p!.id, a), sup.answer(p!.id, a)])
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    expect(codex.callsOf('answer')).toHaveLength(1)
  })

  it('answering an expired or unknown request reports why instead of sending', async () => {
    const run = await sup.startRun('claude', msg('Edit it'), { folder: root })
    claude.emit(run.id, { type: 'request.opened', providerRequestId: 'r1', kind: 'approval', prompt: {} })
    const [p] = pendingOf(run.id)
    claude.emit(run.id, { type: 'run.failed', message: 'boom' })
    expect(await sup.answer(p!.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: false, reason: 'expired' })
    expect(await sup.answer('nope', { kind: 'approval', decision: 'accept' })).toEqual({ ok: false, reason: 'not_found' })
    expect(claude.callsOf('answer')).toHaveLength(0)
  })

  it('the run waits on nothing once the request is answered, and works on', async () => {
    const run = await sup.startRun('claude', msg('Edit it'), { folder: root })
    claude.emit(run.id, { type: 'request.opened', providerRequestId: 'r1', kind: 'question', prompt: {} })
    expect(state(run.id)).toEqual({ running: true, open: 1 })
    const [p] = pendingOf(run.id)
    await sup.answer(p!.id, { kind: 'question', answers: { Q: 'A' } })
    expect(state(run.id)).toEqual({ running: true, open: 0 })
  })
})
