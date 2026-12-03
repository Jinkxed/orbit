// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbPath } from '../../src/main/paths'
import { ClaudeAdapter } from '../../src/main/providers/claude/adapter'
import { CodexAdapter } from '../../src/main/providers/codex/adapter'
import { FakeAdapter } from '../../src/main/providers/fake'
import type { ProviderAdapter } from '../../src/main/providers/types'
import type { Provider } from '../../src/shared/types'
import { boardLayout, setPinned } from '../../src/main/store/board'
import { openDb } from '../../src/main/store/db'
import { createGoal, listGoals } from '../../src/main/store/goals'
import { appendEvent, getRun, listEventsForGoal, listPendingForGoal, openPending } from '../../src/main/store/runs'
import { RunSupervisor } from '../../src/main/supervisor'
import { CLOSED_WHILE_ACTIVE } from '../../src/shared/runs'
import { FakeAppServer, HOLD, loadFixture } from './providers/fakeAppServer'
import { FakeClaude, loadClaudeFixture } from './providers/fakeClaude'
import { msg } from './helpers'

let root: string
let db: DatabaseSync
let goalId: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-restart-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  goalId = createGoal(db, { title: 'Restart goal', icon: 'rocket', color: 'blue' }).id
})
afterEach(() => {
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const waitFor = (pred: () => boolean) => vi.waitFor(() => expect(pred()).toBe(true), { timeout: 3000 })
const turn2 = { turn: { id: 'turn-2', status: 'inProgress', items: [], error: null } }

function codexWith(fixture: string, configure?: (s: FakeAppServer, index: number) => void) {
  const servers: FakeAppServer[] = []
  const adapter = new CodexAdapter({
    binPath: '/fake/codex',
    env: {},
    spawn: () => {
      const s = new FakeAppServer(loadFixture(fixture))
      s.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'] } }))
      configure?.(s, servers.length)
      servers.push(s)
      return s
    },
  })
  return { adapter, servers }
}

/** The child asks for an approval on its next turn, with JSON-RPC id 0 as every new app-server numbers it. */
function approvalOnNextTurn(s: FakeAppServer): void {
  s.handlers.set('turn/start', (p) => {
    setImmediate(() =>
      s.emitLine({
        id: 0,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: p['threadId'], turnId: 'turn-2', itemId: 'x', command: 'echo again' },
      }),
    )
    return turn2
  })
}

function claudeWith(fixture: string) {
  const children: FakeClaude[] = []
  const adapter = new ClaudeAdapter({
    binPath: '/fake/claude',
    env: {},
    newSessionId: () => '11111111-2222-4333-8444-555555555555',
    spawn: () => {
      const c = new FakeClaude(loadClaudeFixture(fixture))
      children.push(c)
      return c
    },
  })
  return { adapter, children }
}

function supervise(adapters: Partial<Record<Provider, ProviderAdapter>>) {
  return new RunSupervisor(
    db,
    { claude: adapters.claude ?? new FakeAdapter('claude'), codex: adapters.codex ?? new FakeAdapter('codex'), gemini: adapters.gemini ?? new FakeAdapter('gemini') },
    () => {},
  )
}

describe('Codex request ids across a child restart', () => {
  it('request id 0 on a restarted child opens a new row and reaches the goal as needs you', async () => {
    const { adapter, servers } = codexWith('approval', (s, i) => {
      // The restarted child's first approval reuses JSON-RPC id 0.
      if (i === 1) approvalOnNextTurn(s)
    })
    const sup = supervise({ codex: adapter })
    const run = await sup.startRun(goalId, 'codex', msg('run the command'))
    await waitFor(() => listPendingForGoal(db, goalId).length === 1)
    const first = listPendingForGoal(db, goalId)[0]!
    expect(first.providerRequestId).toMatch(/\.1:0$/)
    expect(await sup.answer(first.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: true })
    await waitFor(() => getRun(db, run.id)!.status === 'idle')

    const closed = new Promise((r) => servers[0]!.once('close', r))
    servers[0]!.die(1, ['boom'])
    await closed
    await sup.continueRun(run.id, msg('do it again'))

    await waitFor(() => listPendingForGoal(db, goalId).length === 2)
    const second = listPendingForGoal(db, goalId)[1]!
    expect(second.providerRequestId).toMatch(/\.2:0$/)
    expect(second.state).toBe('open')
    expect(listEventsForGoal(db, goalId).filter((e) => e.event.type === 'request.opened')).toHaveLength(2)
    expect(listGoals(db).find((g) => g.id === goalId)!.status).toBe('needs_you')
    expect(await sup.answer(second.id, { kind: 'approval', decision: 'decline' })).toEqual({ ok: true })
    expect(servers[1]!.responsesTo(0)).toEqual([{ jsonrpc: '2.0', id: 0, result: { decision: 'decline' } }])
  })

  it('request id 0 after an Orbit relaunch opens a new row beside the answered one from the last launch', async () => {
    const first = codexWith('approval')
    const firstSup = supervise({ codex: first.adapter })
    const run = await firstSup.startRun(goalId, 'codex', msg('run the command'))
    await waitFor(() => listPendingForGoal(db, goalId).length === 1)
    const old = listPendingForGoal(db, goalId)[0]!
    expect(await firstSup.answer(old.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: true })
    await waitFor(() => getRun(db, run.id)!.status === 'idle')
    first.adapter.dispose()

    // The relaunched Orbit's adapter and app-server both count from the start again.
    const second = codexWith('approval', approvalOnNextTurn)
    const sup = supervise({ codex: second.adapter })
    await sup.continueRun(run.id, msg('do it again'))

    // The approval arrived; the INSERT OR IGNORE must not fold it into the answered row from the last launch.
    await waitFor(() => listEventsForGoal(db, goalId).filter((e) => e.event.type === 'request.opened').length === 2)
    expect(listPendingForGoal(db, goalId).map((p) => p.state)).toEqual(['answered', 'open'])
    const fresh = listPendingForGoal(db, goalId)[1]!
    expect(fresh.providerRequestId).not.toBe(old.providerRequestId)
    expect(listGoals(db).find((g) => g.id === goalId)!.status).toBe('needs_you')
    expect(await sup.answer(fresh.id, { kind: 'approval', decision: 'decline' })).toEqual({ ok: true })
    expect(second.servers[0]!.responsesTo(0)).toEqual([{ jsonrpc: '2.0', id: 0, result: { decision: 'decline' } }])
  })
})

describe('Parity: the CLI child dies while the run is idle, then the run continues', () => {
  it('codex', async () => {
    const { adapter, servers } = codexWith('simple', (s, i) => {
      if (i === 1) s.handlers.set('turn/start', () => turn2)
    })
    const sup = supervise({ codex: adapter })
    const run = await sup.startRun(goalId, 'codex', msg('hi'))
    await waitFor(() => getRun(db, run.id)!.status === 'idle')
    const closed = new Promise((r) => servers[0]!.once('close', r))
    servers[0]!.die(1, ['boom'])
    await closed
    await new Promise((r) => setTimeout(r, 20))
    expect(getRun(db, run.id)!.status).toBe('idle')

    await sup.continueRun(run.id, msg('carry on'))
    expect(getRun(db, run.id)!.status).toBe('running')
    expect(servers[1]!.sent('thread/resume')).toHaveLength(1)
    const input = (servers[1]!.sent('turn/start')[0]!['params'] as { input: unknown })['input']
    expect(input).toEqual([{ type: 'text', text: 'carry on', text_elements: [] }])
  })

  it('claude', async () => {
    const { adapter, children } = claudeWith('two-turns')
    const sup = supervise({ claude: adapter })
    const run = await sup.startRun(goalId, 'claude', msg('Remember PLUM. Reply OK.'))
    await waitFor(() => getRun(db, run.id)!.status === 'idle')
    const closed = new Promise((r) => children[0]!.once('close', r))
    children[0]!.die(0)
    await closed
    await new Promise((r) => setTimeout(r, 20))
    expect(getRun(db, run.id)!.status).toBe('idle')

    await sup.continueRun(run.id, msg('What word?'))
    expect(children).toHaveLength(2)
    expect(children[1]!.userMessages).toHaveLength(1)
    await waitFor(() => getRun(db, run.id)!.status === 'idle')
    expect(getRun(db, run.id)!.error).toBeNull()
  })
})

describe('Recovery: reconcile from the provider record after a restart', () => {
  const soon = () => new Date(Date.now() + 1000).toISOString()

  /** A relaunch on the same database: fresh fake adapters, a fresh supervisor, hooks recorded. */
  function relaunch(configure?: (claude: FakeAdapter) => void) {
    const claude = new FakeAdapter('claude')
    configure?.(claude)
    const hooks: string[] = []
    const sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini') }, () => {}, {
      onTurnEnded: (r) => hooks.push(`ended:${r.id}`),
      onTurnCompleted: (r) => hooks.push(`completed:${r.id}`),
    })
    return { claude, sup, hooks }
  }

  const sentMethods = (a: FakeAdapter) => a.calls.map((c) => c.method).filter((m) => m !== 'readHistory')
  const goalStatus = () => listGoals(db).find((g) => g.id === goalId)!.status
  const eventsOf = (runId: string) => listEventsForGoal(db, goalId).filter((e) => e.runId === runId).map((e) => e.event)

  it('restart recovers a turn that finished while closed: run idle with output, message stored with recovered flag, goal ready to review', async () => {
    const run = await supervise({}).startRun(goalId, 'claude', msg('Fix the login bug'))
    expect(getRun(db, run.id)!.status).toBe('running')

    const { claude, sup, hooks } = relaunch((c) =>
      c.history.set(`fake-${run.id}`, {
        turns: [{ userText: 'Fix the login bug', status: 'completed', assistantFinal: 'Fixed in auth.ts.', endedAt: soon() }],
        lastActivityAt: soon(),
      }),
    )
    await sup.reconcileAfterRestart()

    const after = getRun(db, run.id)!
    expect(after).toMatchObject({ status: 'idle', hasOutput: true, error: null })
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'message', role: 'assistant', text: 'Fixed in auth.ts.', final: true, recovered: true })
    expect(goalStatus()).toBe('ready_to_review')
    expect(hooks).toEqual([`ended:${run.id}`, `completed:${run.id}`])
    expect(claude.callsOf('readHistory')).toEqual([{ method: 'readHistory', nativeRef: `fake-${run.id}` }])
    expect(sentMethods(claude)).toEqual([])

    // A second launch does not recover again.
    const again = relaunch((c) => c.history.set(`fake-${run.id}`, null))
    await again.sup.reconcileAfterRestart()
    expect(again.claude.calls).toEqual([])
    expect(eventsOf(run.id).filter((e) => e.type === 'message' && e.recovered)).toHaveLength(1)
  })

  it('restart with in-progress record leaves the run interrupted with the closed-while-active error', async () => {
    const run = await supervise({}).startRun(goalId, 'claude', msg('Fix the login bug'))
    const { sup, hooks } = relaunch((c) =>
      c.history.set(`fake-${run.id}`, {
        turns: [{ userText: 'Fix the login bug', status: 'in_progress', assistantFinal: null, endedAt: null }],
        lastActivityAt: soon(),
      }),
    )
    await sup.reconcileAfterRestart()
    expect(getRun(db, run.id)).toMatchObject({ status: 'interrupted', error: CLOSED_WHILE_ACTIVE, hasOutput: false })
    expect(eventsOf(run.id).some((e) => e.type === 'message' && e.role === 'assistant')).toBe(false)
    expect(hooks).toEqual([`ended:${run.id}`])
  })

  it('restart marks an unconfirmed send delivery uncertain and sends nothing', async () => {
    const first = supervise({})
    const run = await first.startRun(goalId, 'claude', msg('Draft the memo'))
    db.prepare("UPDATE runs SET status = 'idle' WHERE id = ?").run(run.id)
    await first.continueRun(run.id, msg('Now shorten it'))
    expect(getRun(db, run.id)!.status).toBe('running')

    const { claude, sup } = relaunch((c) =>
      c.history.set(`fake-${run.id}`, {
        turns: [{ userText: 'Draft the memo', status: 'completed', assistantFinal: 'Memo.', endedAt: new Date(Date.now() - 1000).toISOString() }],
        lastActivityAt: new Date(Date.now() - 1000).toISOString(),
      }),
    )
    await sup.reconcileAfterRestart()

    expect(getRun(db, run.id)).toMatchObject({ status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'delivery.uncertain', text: 'Now shorten it' })
    expect(sentMethods(claude)).toEqual([])
  })

  it('history read failure leaves the run interrupted', async () => {
    const run = await supervise({}).startRun(goalId, 'claude', msg('Fix the login bug'))
    const { claude, sup } = relaunch((c) => {
      c.history.set(`fake-${run.id}`, {
        turns: [{ userText: 'Fix the login bug', status: 'completed', assistantFinal: 'Fixed.', endedAt: soon() }],
        lastActivityAt: soon(),
      })
      c.historyError = new Error('EACCES')
    })
    await sup.reconcileAfterRestart()
    expect(getRun(db, run.id)).toMatchObject({ status: 'interrupted', error: CLOSED_WHILE_ACTIVE, hasOutput: false })
    expect(eventsOf(run.id).some((e) => e.type === 'delivery.uncertain')).toBe(false)
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'recovery.record', record: 'unreadable' })
    expect(sentMethods(claude)).toEqual([])
    // Not a check: the run is read again at the next launch.
    expect(db.prepare('SELECT recovery_checked_at AS at FROM runs WHERE id = ?').get(run.id)).toEqual({ at: null })

    // Still unreadable: read again, and the note is not repeated.
    const again = relaunch((c) => (c.historyError = new Error('EACCES')))
    await again.sup.reconcileAfterRestart()
    expect(again.claude.callsOf('readHistory')).toHaveLength(1)
    expect(eventsOf(run.id).filter((e) => e.type === 'recovery.record')).toHaveLength(1)

    // Readable at last: the turn that finished while closed is recovered, and the run is checked.
    const third = relaunch((c) =>
      c.history.set(`fake-${run.id}`, {
        turns: [{ userText: 'Fix the login bug', status: 'completed', assistantFinal: 'Fixed.', endedAt: soon() }],
        lastActivityAt: soon(),
      }),
    )
    await third.sup.reconcileAfterRestart()
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: true, error: null })
    expect(eventsOf(run.id).slice(-2)).toEqual([
      { type: 'recovery.record', record: 'found' },
      { type: 'message', role: 'assistant', text: 'Fixed.', final: true, recovered: true },
    ])
    expect((db.prepare('SELECT recovery_checked_at AS at FROM runs WHERE id = ?').get(run.id) as { at: number | null }).at).not.toBeNull()
  })

  it('a timed-out read is not a check either', async () => {
    const run = await supervise({}).startRun(goalId, 'claude', msg('Fix the login bug'))
    vi.useFakeTimers()
    try {
      const { claude, sup } = relaunch()
      claude.readHistory = () => new Promise(() => {})
      const done = sup.reconcileAfterRestart()
      await vi.advanceTimersByTimeAsync(10_000)
      await done
    } finally {
      vi.useRealTimers()
    }
    expect(getRun(db, run.id)).toMatchObject({ status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'recovery.record', record: 'unreadable' })
    expect(db.prepare('SELECT recovery_checked_at AS at FROM runs WHERE id = ?').get(run.id)).toEqual({ at: null })
  })

  it('reconcile runs each provider read in parallel with a 10s cap', async () => {
    const a = await supervise({}).startRun(goalId, 'claude', msg('Run A'))
    const b = await supervise({}).startRun(goalId, 'claude', msg('Run B'))
    vi.useFakeTimers()
    try {
      const started: string[] = []
      const { claude, sup } = relaunch()
      claude.readHistory = (nativeRef: string) => {
        started.push(nativeRef)
        // Run A's read never settles, like a Codex connect() that hangs outside the adapter's own deadline.
        if (nativeRef === `fake-${a.id}`) return new Promise(() => {})
        return new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                turns: [{ userText: 'Run B', status: 'completed', assistantFinal: 'B done.', endedAt: soon() }],
                lastActivityAt: soon(),
                precision: 'ms',
              }),
            5000,
          ),
        )
      }
      let settled = false
      const done = sup.reconcileAfterRestart().then(() => (settled = true))
      await vi.advanceTimersByTimeAsync(0)
      expect(started.sort()).toEqual([`fake-${a.id}`, `fake-${b.id}`].sort())
      await vi.advanceTimersByTimeAsync(9_999)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await done
      expect(getRun(db, a.id)).toMatchObject({ status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
      expect(getRun(db, b.id)).toMatchObject({ status: 'idle', hasOutput: true })
    } finally {
      vi.useRealTimers()
    }
  })

  it('a run already interrupted by an earlier launch is checked once within a day, older ones are not', async () => {
    const recent = await supervise({}).startRun(goalId, 'claude', msg('Recent'))
    const old = await supervise({}).startRun(goalId, 'claude', msg('Old'))
    const day = 24 * 60 * 60 * 1000
    db.prepare('UPDATE runs SET status = ?, error = ? WHERE id IN (?, ?)').run('interrupted', CLOSED_WHILE_ACTIVE, recent.id, old.id)
    db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(Date.now() - day - 60_000, old.id)
    const record = (text: string) => ({
      turns: [{ userText: text, status: 'completed' as const, assistantFinal: `${text} done.`, endedAt: soon() }],
      lastActivityAt: soon(),
    })
    const { claude, sup, hooks } = relaunch((c) => {
      c.history.set(`fake-${recent.id}`, record('Recent'))
      c.history.set(`fake-${old.id}`, record('Old'))
    })
    await sup.reconcileAfterRestart()
    expect(claude.callsOf('readHistory').map((c) => c.nativeRef)).toEqual([`fake-${recent.id}`])
    expect(getRun(db, recent.id)).toMatchObject({ status: 'idle', hasOutput: true, error: null })
    expect(getRun(db, old.id)!.status).toBe('interrupted')
    expect(hooks).toEqual([`ended:${recent.id}`, `completed:${recent.id}`])
  })

  it('recovering a run expires its open requests', async () => {
    const run = await supervise({}).startRun(goalId, 'claude', msg('Fix the login bug'))
    openPending(db, run.id, { providerRequestId: 'r1', kind: 'approval', prompt: {} })
    expect(listPendingForGoal(db, goalId).map((p) => p.state)).toEqual(['open'])
    const { sup } = relaunch((c) =>
      c.history.set(`fake-${run.id}`, {
        turns: [{ userText: 'Fix the login bug', status: 'completed', assistantFinal: 'Fixed.', endedAt: soon() }],
        lastActivityAt: soon(),
      }),
    )
    await sup.reconcileAfterRestart()
    expect(getRun(db, run.id)!.status).toBe('idle')
    expect(listPendingForGoal(db, goalId).map((p) => p.state)).toEqual(['expired'])
  })

  it('run.started and heartbeat events after the send do not prove delivery', async () => {
    const run = await supervise({}).startRun(goalId, 'claude', msg('Hello there'))
    appendEvent(db, run.id, { type: 'heartbeat' })
    appendEvent(db, run.id, { type: 'run.started', nativeRef: `fake-${run.id}` })
    expect(eventsOf(run.id).map((e) => e.type)).toEqual(['message', 'run.started', 'heartbeat', 'run.started'])
    const { claude, sup } = relaunch()
    await sup.reconcileAfterRestart()
    expect(getRun(db, run.id)).toMatchObject({ status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'delivery.uncertain', text: 'Hello there', resend: 'fresh' })
    expect(sentMethods(claude)).toEqual([])
  })

  it('a first message the record never shows is sent again as a fresh start of the same run, never a resume', async () => {
    const run = await supervise({}).startRun(goalId, 'claude', msg('Draft the memo'))
    const { claude, sup } = relaunch()
    await sup.reconcileAfterRestart()
    expect(eventsOf(run.id).slice(-2)).toEqual([
      { type: 'recovery.record', record: 'missing' },
      { type: 'delivery.uncertain', text: 'Draft the memo', resend: 'fresh' },
    ])

    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(claude.callsOf('resume')).toEqual([])
    expect(claude.callsOf('send')).toEqual([])
    expect(claude.callsOf('start').map((c) => [c.cfg.runId, c.cfg.nativeRef, c.firstMessage])).toEqual([
      [run.id, undefined, 'Draft the memo'],
    ])
    expect(getRun(db, run.id)).toMatchObject({ status: 'running', error: null, nativeRef: `fake-${run.id}` })
    expect(eventsOf(run.id).slice(-3).map((e) => e.type)).toEqual(['delivery.resolved', 'message', 'run.started'])
  })

  it('a handoff first message sent again fresh keeps its handoff, so the log still shows the instruction and the context', async () => {
    const run = await supervise({}).startRun(goalId, 'claude', msg('Carry on\n\nCONTEXT'))
    const handoff = { instruction: 'Carry on', context: 'CONTEXT', items: 2 }
    db.prepare("UPDATE events SET payload = json_set(payload, '$.handoff', json(?)) WHERE run_id = ? AND type = 'message'").run(
      JSON.stringify(handoff),
      run.id,
    )
    const { claude, sup } = relaunch()
    await sup.reconcileAfterRestart()
    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(claude.callsOf('start').map((c) => c.firstMessage)).toEqual(['Carry on\n\nCONTEXT'])
    const sent = eventsOf(run.id).filter((e) => e.type === 'message' && e.role === 'user')
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual({ type: 'message', role: 'user', text: 'Carry on\n\nCONTEXT', final: true, handoff })
  })

  it('a first message is sent fresh even when the record exists, and with no session id at all', async () => {
    const withRecord = await supervise({}).startRun(goalId, 'claude', msg('With a record'))
    const noRef = await supervise({}).startRun(goalId, 'claude', msg('No session id'))
    db.prepare('UPDATE runs SET native_ref = NULL WHERE id = ?').run(noRef.id)
    const { claude, sup } = relaunch((c) =>
      // The session exists (created at the send) but shows no turn yet.
      c.history.set(`fake-${withRecord.id}`, { turns: [], lastActivityAt: null }),
    )
    await sup.reconcileAfterRestart()
    expect(claude.callsOf('readHistory').map((c) => c.nativeRef)).toEqual([`fake-${withRecord.id}`])
    expect(eventsOf(withRecord.id).at(-1)).toEqual({ type: 'delivery.uncertain', text: 'With a record', resend: 'fresh' })
    expect(eventsOf(noRef.id).at(-1)).toEqual({ type: 'delivery.uncertain', text: 'No session id', resend: 'fresh' })
    expect(eventsOf(withRecord.id).some((e) => e.type === 'recovery.record')).toBe(false)

    expect(await sup.resolveDelivery(noRef.id, 'resend')).toEqual({ ok: true })
    expect(claude.callsOf('start').map((c) => c.firstMessage)).toEqual(['No session id'])
    expect(getRun(db, noRef.id)).toMatchObject({ status: 'running', nativeRef: `fake-${noRef.id}` })
  })

  it("a fresh start that gives the run its native ref moves its card and tells onCardMoved", async () => {
    const run = await supervise({}).startRun(goalId, 'claude', { text: 'Draft the memo', images: [] })
    db.prepare('UPDATE runs SET native_ref = NULL WHERE id = ?').run(run.id)
    setPinned(db, `run:${run.id}`, true)
    const claude = new FakeAdapter('claude')
    // No run.started from the adapter: the card moves only where startFresh stores the new ref.
    claude.emitRunStarted = false
    const moved: string[] = []
    const sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini') }, () => {}, { onCardMoved: (r) => moved.push(r.id) })
    await sup.reconcileAfterRestart()
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'delivery.uncertain', text: 'Draft the memo', resend: 'fresh' })

    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(getRun(db, run.id)!.nativeRef).toBe(`fake-${run.id}`)
    expect(boardLayout(db).pinned).toEqual([`claude:fake-${run.id}`])
    expect(moved).toEqual([run.id])
  })

  it('a later message whose session record is gone offers only dismiss', async () => {
    const first = supervise({})
    const run = await first.startRun(goalId, 'claude', msg('Draft the memo'))
    db.prepare("UPDATE runs SET status = 'idle' WHERE id = ?").run(run.id)
    await first.continueRun(run.id, msg('Now shorten it'))
    const { claude, sup } = relaunch()
    await sup.reconcileAfterRestart()
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'delivery.uncertain', text: 'Now shorten it', resend: 'none' })

    await expect(sup.resolveDelivery(run.id, 'resend')).rejects.toThrow('Start a new run to send it again')
    expect(sentMethods(claude)).toEqual([])
    expect(eventsOf(run.id).at(-1)?.type).toBe('delivery.uncertain')
    expect(await sup.resolveDelivery(run.id, 'dismiss')).toEqual({ ok: true })
    expect(eventsOf(run.id).at(-1)?.type).toBe('delivery.resolved')
  })

  it('codex: a fresh start opens a new thread and stores its id, with no thread/resume', async () => {
    const { adapter, servers } = codexWith('simple', (s) =>
      s.handlers.set('thread/read', () => {
        const id = s.sent('thread/read').at(-1)!['id']
        setImmediate(() => s.emitLine({ id, error: { code: -32600, message: 'thread not loaded: x' } }))
        return HOLD
      }),
    )
    const run = await supervise({}).startRun(goalId, 'codex', msg('Summarize the repo'))
    db.prepare("UPDATE runs SET native_ref = 'thr-gone' WHERE id = ?").run(run.id)
    const sup = supervise({ codex: adapter })
    await sup.reconcileAfterRestart()
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'delivery.uncertain', text: 'Summarize the repo', resend: 'fresh' })

    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    await waitFor(() => getRun(db, run.id)!.status === 'idle')
    const server = servers.at(-1)!
    expect(server.sent('thread/resume')).toEqual([])
    expect(server.sent('thread/start')).toHaveLength(1)
    expect(server.sent('turn/start').map((m) => (m['params'] as { input: { text: string }[] }).input[0]!.text)).toEqual([
      'Summarize the repo',
    ])
    expect(getRun(db, run.id)!.nativeRef).not.toBe('thr-gone')
    expect(getRun(db, run.id)!.nativeRef).toBeTruthy()
  })

  it('claude: a fresh start uses a new --session-id, never --resume', async () => {
    const args: string[][] = []
    const adapter = new ClaudeAdapter({
      binPath: '/fake/claude',
      env: {},
      newSessionId: () => '99999999-2222-4333-8444-555555555555',
      spawn: (_bin, a) => {
        args.push(a)
        return new FakeClaude(loadClaudeFixture('simple'))
      },
    })
    const run = await supervise({}).startRun(goalId, 'claude', msg('Draft the memo'))
    db.prepare("UPDATE runs SET status = 'interrupted', error = ? WHERE id = ?").run(CLOSED_WHILE_ACTIVE, run.id)
    appendEvent(db, run.id, { type: 'delivery.uncertain', text: 'Draft the memo', resend: 'fresh' })
    const sup = supervise({ claude: adapter })
    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(args).toHaveLength(1)
    expect(args[0]).toContain('--session-id')
    expect(args[0]).toContain('99999999-2222-4333-8444-555555555555')
    expect(args[0]).not.toContain('--resume')
    expect(getRun(db, run.id)!.nativeRef).toBe('99999999-2222-4333-8444-555555555555')
  })
})
