// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dbPath } from '../../src/main/paths'
import { FakeAdapter } from '../../src/main/providers/fake'
import { openDb } from '../../src/main/store/db'
import { createGoal, listGoals } from '../../src/main/store/goals'
import { listPendingForGoal } from '../../src/main/store/runs'
import { RunSupervisor } from '../../src/main/supervisor'
import { msg } from './helpers'

let root: string
let db: DatabaseSync
let claude: FakeAdapter
let codex: FakeAdapter
let broadcasts: (string | null)[]
let sup: RunSupervisor
let goalId: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-test-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  claude = new FakeAdapter('claude')
  codex = new FakeAdapter('codex')
  broadcasts = []
  sup = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini') }, (g) => broadcasts.push(g))
  goalId = createGoal(db, { title: 'Pending goal', icon: 'rocket', color: 'blue' }).id
})
afterEach(() => {
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const status = () => listGoals(db).find((g) => g.id === goalId)!.status

describe('pending requests', () => {
  it('request.opened sets goal needs_you and broadcasts', async () => {
    const run = await sup.startRun(goalId, 'codex', msg('Run the tests'))
    expect(status()).toBe('working')
    broadcasts.length = 0
    codex.emit(run.id, {
      type: 'request.opened',
      providerRequestId: '7',
      kind: 'approval',
      prompt: { method: 'item/commandExecution/requestApproval', params: { command: 'npm test' } },
    })
    expect(status()).toBe('needs_you')
    expect(broadcasts).toContain(goalId)
    expect(listPendingForGoal(db, goalId)[0]).toMatchObject({ kind: 'approval', state: 'open', providerRequestId: '7' })
  })

  it('redelivered request.opened with same providerRequestId does not create a second row', async () => {
    const run = await sup.startRun(goalId, 'claude', msg('Edit it'))
    const opened = { type: 'request.opened', providerRequestId: 'r1', kind: 'approval', prompt: { tool_name: 'Bash' } } as const
    claude.emit(run.id, opened)
    claude.emit(run.id, opened)
    expect(listPendingForGoal(db, goalId)).toHaveLength(1)
    const [p] = listPendingForGoal(db, goalId)
    await sup.answer(p!.id, { kind: 'approval', decision: 'accept' })
    // A redelivery after the answer must not reopen the row either.
    claude.emit(run.id, opened)
    expect(listPendingForGoal(db, goalId)).toHaveLength(1)
    expect(listPendingForGoal(db, goalId)[0]!.state).toBe('answered')
  })

  it('second answer returns {ok:false, reason:already_answered} and sends nothing', async () => {
    const run = await sup.startRun(goalId, 'claude', msg('Edit it'))
    claude.emit(run.id, { type: 'request.opened', providerRequestId: 'r1', kind: 'approval', prompt: { tool_name: 'Bash' } })
    const [p] = listPendingForGoal(db, goalId)
    const answer = { kind: 'approval', decision: 'accept' } as const
    const first = await sup.answer(p!.id, answer)
    const second = await sup.answer(p!.id, answer)
    expect(first).toEqual({ ok: true })
    expect(second).toEqual({ ok: false, reason: 'already_answered' })
    expect(claude.callsOf('answer')).toHaveLength(1)
  })

  it('concurrent answers deliver exactly once', async () => {
    const run = await sup.startRun(goalId, 'codex', msg('Run it'))
    codex.emit(run.id, { type: 'request.opened', providerRequestId: '1', kind: 'approval', prompt: {} })
    const [p] = listPendingForGoal(db, goalId)
    const a = { kind: 'approval', decision: 'decline' } as const
    const results = await Promise.all([sup.answer(p!.id, a), sup.answer(p!.id, a)])
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    expect(codex.callsOf('answer')).toHaveLength(1)
  })

  it('answering an expired or unknown request reports why instead of sending', async () => {
    const run = await sup.startRun(goalId, 'claude', msg('Edit it'))
    claude.emit(run.id, { type: 'request.opened', providerRequestId: 'r1', kind: 'approval', prompt: {} })
    const [p] = listPendingForGoal(db, goalId)
    claude.emit(run.id, { type: 'run.failed', message: 'boom' })
    expect(await sup.answer(p!.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: false, reason: 'expired' })
    expect(await sup.answer('nope', { kind: 'approval', decision: 'accept' })).toEqual({ ok: false, reason: 'not_found' })
    expect(claude.callsOf('answer')).toHaveLength(0)
  })

  it('goal returns to working after the request is answered', async () => {
    const run = await sup.startRun(goalId, 'claude', msg('Edit it'))
    claude.emit(run.id, { type: 'request.opened', providerRequestId: 'r1', kind: 'question', prompt: {} })
    expect(status()).toBe('needs_you')
    const [p] = listPendingForGoal(db, goalId)
    await sup.answer(p!.id, { kind: 'question', answers: { Q: 'A' } })
    expect(status()).toBe('working')
  })
})
