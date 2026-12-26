// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { keeperDir, keeperSocket, newKeeperGen } from '../../src/main/keeper/protocol'
import { dbPath } from '../../src/main/paths'
import { ClaudeAdapter } from '../../src/main/providers/claude/adapter'
import { CodexAdapter, ticketContext } from '../../src/main/providers/codex/adapter'
import { FakeAdapter } from '../../src/main/providers/fake'
import { ProcessAwayError, processAwayMessage, providerStartingMessage, type ProviderAdapter, type RunConfig } from '../../src/main/providers/types'
import type { Provider } from '../../src/shared/types'
import { boardLayout, setPinned } from '../../src/main/store/board'
import { openDb } from '../../src/main/store/db'
import { appendEvent, getPending, getRun, keeperStateStore, lastUserTurn, listEventsForRun, openPending, storedItemIds } from '../../src/main/store/runs'
import { QUITTING, RunSupervisor } from '../../src/main/supervisor'
import { CLOSED_WHILE_ACTIVE } from '../../src/shared/runs'
import { FakeAppServer, HOLD, loadFixture, noSkills } from './providers/fakeAppServer'
import { FakeClaude, loadClaudeFixture } from './providers/fakeClaude'
import { msg } from './helpers'
import { deferred } from '../deferred'
import { waitUntil } from '../processes'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-restart-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** Every request of the run, whatever its state, oldest first: read straight from the table, so a lost or extra row shows. */
const pendingOf = (runId: string) =>
  (db.prepare('SELECT id FROM pending_requests WHERE run_id = ? ORDER BY created_at, rowid').all(runId) as { id: string }[]).map((r) => getPending(db, r.id)!)
/** The run's stored events, in order. */
const eventsOf = (runId: string) => listEventsForRun(db, runId)
/** The sequence of the run's last user message, which an uncertain delivery names: read straight from the table. */
const lastUserSeq = (runId: string) =>
  (db.prepare("SELECT seq FROM events WHERE run_id = ? AND type = 'message' AND json_extract(payload, '$.role') = 'user' ORDER BY seq DESC LIMIT 1").get(runId) as { seq: number }).seq
const waitFor = (pred: () => boolean) => vi.waitFor(() => expect(pred()).toBe(true), { timeout: 3000 })
/** Taken before any test fakes the timers. */
const realSetTimeout = setTimeout
/**
 * Waits in real time, under fake timers, until `pred` holds: the launch check lists the keeper folders (real file I/O)
 * before it reattaches or reads anything, so a test's fake clock starts counting only once that has answered.
 */
async function untilListed(pred: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !pred(); i++) await new Promise((r) => realSetTimeout(r, 5))
  expect(pred()).toBe(true)
}
const turn2 = { turn: { id: 'turn-2', status: 'inProgress', items: [], error: null } }

function codexWith(fixture: string, configure?: (s: FakeAppServer, index: number) => void) {
  const servers: FakeAppServer[] = []
  const adapter = new CodexAdapter({ injectSkills: noSkills,
    binPath: '/fake/codex',
    env: {},
    // As Orbit wires it, so a launch check runs the real reattach.
    storedItemIds: (runId) => storedItemIds(db, runId),
    lastUserTurn: (runId) => lastUserTurn(db, runId),
    spawn: () => {
      const s = new FakeAppServer(loadFixture(fixture))
      // Resumed with its turns, as reattach asks for them (none here).
      s.handlers.set('thread/resume', (p) => ({ thread: { id: p['threadId'], turns: [] } }))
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
    injectSkills: noSkills,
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
    { claude: adapters.claude ?? new FakeAdapter('claude'), codex: adapters.codex ?? new FakeAdapter('codex'), gemini: adapters.gemini ?? new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') },
    () => {},
  )
}

describe('Codex request ids across a child restart', () => {
  it('request id 0 on a restarted child opens a new row and waits on you', async () => {
    const { adapter, servers } = codexWith('approval', (s, i) => {
      // The restarted child's first approval reuses JSON-RPC id 0.
      if (i === 1) approvalOnNextTurn(s)
    })
    const sup = supervise({ codex: adapter })
    const run = await sup.startRun('codex', msg('run the command'), { folder: root })
    await waitFor(() => pendingOf(run.id).length === 1)
    const first = pendingOf(run.id)[0]!
    // Named by thread and item, never by the JSON-RPC id both children use.
    expect(first.providerRequestId).toMatch(/:exec-[0-9a-f-]+$/)
    expect(await sup.answer(first.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: true })
    await waitFor(() => getRun(db, run.id)!.status === 'idle')

    const closed = new Promise((r) => servers[0]!.once('close', r))
    servers[0]!.die(1, ['boom'])
    await closed
    await sup.continueRun(run.id, msg('do it again'))

    await waitFor(() => pendingOf(run.id).length === 2)
    const second = pendingOf(run.id)[1]!
    expect(second.providerRequestId).toMatch(/:x$/)
    expect(second.state).toBe('open')
    expect(eventsOf(run.id).filter((e) => e.type === 'request.opened')).toHaveLength(2)
    expect(await sup.answer(second.id, { kind: 'approval', decision: 'decline' })).toEqual({ ok: true })
    expect(servers[1]!.responsesTo(0)).toEqual([{ jsonrpc: '2.0', id: 0, result: { decision: 'decline' } }])
  })

  it('request id 0 after an Orbit relaunch opens a new row beside the answered one from the last launch', async () => {
    const first = codexWith('approval')
    const firstSup = supervise({ codex: first.adapter })
    const run = await firstSup.startRun('codex', msg('run the command'), { folder: root })
    await waitFor(() => pendingOf(run.id).length === 1)
    const old = pendingOf(run.id)[0]!
    expect(await firstSup.answer(old.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: true })
    await waitFor(() => getRun(db, run.id)!.status === 'idle')
    first.adapter.dispose()

    // The relaunched Orbit's adapter and app-server both count from the start again.
    const second = codexWith('approval', approvalOnNextTurn)
    const sup = supervise({ codex: second.adapter })
    await sup.continueRun(run.id, msg('do it again'))

    // The approval arrived; the INSERT OR IGNORE must not fold it into the answered row from the last launch.
    await waitFor(() => eventsOf(run.id).filter((e) => e.type === 'request.opened').length === 2)
    expect(pendingOf(run.id).map((p) => p.state)).toEqual(['answered', 'open'])
    const fresh = pendingOf(run.id)[1]!
    expect(fresh.providerRequestId).not.toBe(old.providerRequestId)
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
    const run = await sup.startRun('codex', msg('hi'), { folder: root })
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
    expect(input).toEqual([{ type: 'text', text: 'carry on', text_elements: [] }, ticketContext])
  })

  it('claude', async () => {
    const { adapter, children } = claudeWith('two-turns')
    const sup = supervise({ claude: adapter })
    const run = await sup.startRun('claude', msg('Remember PLUM. Reply OK.'), { folder: root })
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
    const sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, {
      onTurnEnded: (r) => hooks.push(`ended:${r.id}`),
      onTurnCompleted: (r) => hooks.push(`completed:${r.id}`),
    })
    return { claude, sup, hooks }
  }

  const sentMethods = (a: FakeAdapter) => a.calls.map((c) => c.method).filter((m) => m !== 'readHistory')

  it('restart recovers a turn that finished while closed: run idle with output to review, message stored with recovered flag', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    expect(getRun(db, run.id)!.status).toBe('running')

    const { claude, sup, hooks } = relaunch((c) =>
      c.history.set(`fake-${run.id}`, {
        turns: [{ userText: 'Fix the login bug', status: 'completed', assistantFinal: 'Fixed in auth.ts.', startedAt: null, endedAt: soon() }],
        lastActivityAt: soon(),
      }),
    )
    await sup.reconcileAfterRestart()

    const after = getRun(db, run.id)!
    expect(after).toMatchObject({ status: 'idle', hasOutput: true, error: null })
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'message', role: 'assistant', text: 'Fixed in auth.ts.', final: true, recovered: true, replayed: true })
    expect(after.outputSeenAt).toBeNull()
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
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    const { sup, hooks } = relaunch((c) =>
      c.history.set(`fake-${run.id}`, {
        turns: [{ userText: 'Fix the login bug', status: 'in_progress', assistantFinal: null, startedAt: null, endedAt: null }],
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
    const run = await first.startRun('claude', msg('Draft the memo'), { folder: root })
    db.prepare("UPDATE runs SET status = 'idle' WHERE id = ?").run(run.id)
    await first.continueRun(run.id, msg('Now shorten it'))
    expect(getRun(db, run.id)!.status).toBe('running')

    const { claude, sup } = relaunch((c) =>
      c.history.set(`fake-${run.id}`, {
        turns: [{ userText: 'Draft the memo', status: 'completed', assistantFinal: 'Memo.', startedAt: null, endedAt: new Date(Date.now() - 1000).toISOString() }],
        lastActivityAt: new Date(Date.now() - 1000).toISOString(),
      }),
    )
    await sup.reconcileAfterRestart()

    expect(getRun(db, run.id)).toMatchObject({ status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'delivery.uncertain', text: 'Now shorten it', messageSeq: lastUserSeq(run.id) })
    expect(sentMethods(claude)).toEqual([])
  })

  it('history read failure leaves the run interrupted', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    const { claude, sup } = relaunch((c) => {
      c.history.set(`fake-${run.id}`, {
        turns: [{ userText: 'Fix the login bug', status: 'completed', assistantFinal: 'Fixed.', startedAt: null, endedAt: soon() }],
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
        turns: [{ userText: 'Fix the login bug', status: 'completed', assistantFinal: 'Fixed.', startedAt: null, endedAt: soon() }],
        lastActivityAt: soon(),
      }),
    )
    await third.sup.reconcileAfterRestart()
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: true, error: null })
    expect(eventsOf(run.id).slice(-2)).toEqual([
      { type: 'recovery.record', record: 'found' },
      { type: 'message', role: 'assistant', text: 'Fixed.', final: true, recovered: true, replayed: true },
    ])
    expect((db.prepare('SELECT recovery_checked_at AS at FROM runs WHERE id = ?').get(run.id) as { at: number | null }).at).not.toBeNull()
  })

  it('a quit during recovery leaves the turn for the next launch without reporting an interruption', async () => {
    const run = await supervise({}).startRun('claude', msg('Review the draft'), { folder: root })
    const before = eventsOf(run.id)
    const reading = deferred()
    const { sup, hooks } = relaunch((c) => {
      c.readHistory = (_ref, signal) => new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
        reading.resolve()
      })
    })
    const recovery = sup.reconcileAfterRestart()
    await reading.promise
    sup.closeForQuit()
    await recovery
    expect(getRun(db, run.id)).toMatchObject({ status: 'running', error: null })
    expect(eventsOf(run.id)).toEqual(before)
    expect(hooks).toEqual([])

    const next = relaunch((c) => c.history.set(run.nativeRef!, {
      turns: [{ userText: 'Review the draft', status: 'completed', assistantFinal: 'Reviewed.', startedAt: null, endedAt: soon() }],
      lastActivityAt: soon(),
    }))
    await next.sup.reconcileAfterRestart()
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: true, error: null })
    expect(next.hooks).toEqual([`ended:${run.id}`, `completed:${run.id}`])
  })

  it('a timed-out read is not a check either', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    vi.useFakeTimers()
    try {
      const { claude, sup } = relaunch()
      let read: AbortSignal | undefined
      claude.readHistory = (_ref, signal) => {
        read = signal
        return new Promise(() => {})
      }
      const done = sup.reconcileAfterRestart()
      await untilListed(() => read !== undefined)
      expect(read?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(10_000)
      await done
      expect(read?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
    expect(getRun(db, run.id)).toMatchObject({ status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'recovery.record', record: 'unreadable' })
    expect(db.prepare('SELECT recovery_checked_at AS at FROM runs WHERE id = ?').get(run.id)).toEqual({ at: null })
  })

  it('reconcile runs each provider read in parallel with a 10s cap', async () => {
    const a = await supervise({}).startRun('claude', msg('Run A'), { folder: root })
    const b = await supervise({}).startRun('claude', msg('Run B'), { folder: root })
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
                turns: [{ userText: 'Run B', status: 'completed', assistantFinal: 'B done.', startedAt: null, endedAt: soon() }],
                lastActivityAt: soon(),
                precision: 'ms',
              }),
            5000,
          ),
        )
      }
      let settled = false
      const done = sup.reconcileAfterRestart().then(() => (settled = true))
      await untilListed(() => started.length === 2)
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
    const recent = await supervise({}).startRun('claude', msg('Recent'), { folder: root })
    const old = await supervise({}).startRun('claude', msg('Old'), { folder: root })
    const day = 24 * 60 * 60 * 1000
    db.prepare('UPDATE runs SET status = ?, error = ? WHERE id IN (?, ?)').run('interrupted', CLOSED_WHILE_ACTIVE, recent.id, old.id)
    db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(Date.now() - day - 60_000, old.id)
    const record = (text: string) => ({
      turns: [{ userText: text, status: 'completed' as const, assistantFinal: `${text} done.`, startedAt: null, endedAt: soon() }],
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
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    openPending(db, run.id, { providerRequestId: 'r1', kind: 'approval', prompt: {} })
    expect(pendingOf(run.id).map((p) => p.state)).toEqual(['open'])
    const { sup } = relaunch((c) =>
      c.history.set(`fake-${run.id}`, {
        turns: [{ userText: 'Fix the login bug', status: 'completed', assistantFinal: 'Fixed.', startedAt: null, endedAt: soon() }],
        lastActivityAt: soon(),
      }),
    )
    await sup.reconcileAfterRestart()
    expect(getRun(db, run.id)!.status).toBe('idle')
    expect(pendingOf(run.id).map((p) => p.state)).toEqual(['expired'])
  })

  it('run.started and heartbeat events after the send do not prove delivery', async () => {
    const run = await supervise({}).startRun('claude', msg('Hello there'), { folder: root })
    appendEvent(db, run.id, { type: 'heartbeat' })
    appendEvent(db, run.id, { type: 'run.started', nativeRef: `fake-${run.id}` })
    expect(eventsOf(run.id).map((e) => e.type)).toEqual(['message', 'run.started', 'heartbeat', 'run.started'])
    const { claude, sup } = relaunch()
    await sup.reconcileAfterRestart()
    expect(getRun(db, run.id)).toMatchObject({ status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'delivery.uncertain', text: 'Hello there', resend: 'fresh', messageSeq: lastUserSeq(run.id) })
    expect(sentMethods(claude)).toEqual([])
  })

  it('a first message the record never shows is sent again as a fresh start of the same run, never a resume', async () => {
    const run = await supervise({}).startRun('claude', msg('Draft the memo'), { folder: root })
    const { claude, sup } = relaunch()
    await sup.reconcileAfterRestart()
    expect(eventsOf(run.id).slice(-2)).toEqual([
      { type: 'recovery.record', record: 'missing' },
      { type: 'delivery.uncertain', text: 'Draft the memo', resend: 'fresh', messageSeq: lastUserSeq(run.id) },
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

  it('a first message is sent fresh even when the record exists, and with no session id at all', async () => {
    const withRecord = await supervise({}).startRun('claude', msg('With a record'), { folder: root })
    const noRef = await supervise({}).startRun('claude', msg('No session id'), { folder: root })
    db.prepare('UPDATE runs SET native_ref = NULL WHERE id = ?').run(noRef.id)
    const { claude, sup } = relaunch((c) =>
      // The session exists (created at the send) but shows no turn yet.
      c.history.set(`fake-${withRecord.id}`, { turns: [], lastActivityAt: null }),
    )
    await sup.reconcileAfterRestart()
    expect(claude.callsOf('readHistory').map((c) => c.nativeRef)).toEqual([`fake-${withRecord.id}`])
    expect(eventsOf(withRecord.id).at(-1)).toEqual({ type: 'delivery.uncertain', text: 'With a record', resend: 'fresh', messageSeq: lastUserSeq(withRecord.id) })
    expect(eventsOf(noRef.id).at(-1)).toEqual({ type: 'delivery.uncertain', text: 'No session id', resend: 'fresh', messageSeq: lastUserSeq(noRef.id) })
    expect(eventsOf(withRecord.id).some((e) => e.type === 'recovery.record')).toBe(false)

    expect(await sup.resolveDelivery(noRef.id, 'resend')).toEqual({ ok: true })
    expect(claude.callsOf('start').map((c) => c.firstMessage)).toEqual(['No session id'])
    expect(getRun(db, noRef.id)).toMatchObject({ status: 'running', nativeRef: `fake-${noRef.id}` })
  })

  it("a fresh start that gives the run its native ref moves its card and tells onCardMoved", async () => {
    const run = await supervise({}).startRun('claude', { text: 'Draft the memo', images: [] }, { folder: root })
    db.prepare('UPDATE runs SET native_ref = NULL WHERE id = ?').run(run.id)
    setPinned(db, `run:${run.id}`, true)
    const claude = new FakeAdapter('claude')
    // No run.started from the adapter: the card moves only where startFresh stores the new ref.
    claude.emitRunStarted = false
    const moved: string[] = []
    const sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, { onCardMoved: (r) => moved.push(r.id) })
    await sup.reconcileAfterRestart()
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'delivery.uncertain', text: 'Draft the memo', resend: 'fresh', messageSeq: lastUserSeq(run.id) })

    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(getRun(db, run.id)!.nativeRef).toBe(`fake-${run.id}`)
    expect(boardLayout(db).pinned).toEqual([`claude:fake-${run.id}`])
    expect(moved).toEqual([run.id])
  })

  it('a later message whose session record is gone offers only dismiss', async () => {
    const first = supervise({})
    const run = await first.startRun('claude', msg('Draft the memo'), { folder: root })
    db.prepare("UPDATE runs SET status = 'idle' WHERE id = ?").run(run.id)
    await first.continueRun(run.id, msg('Now shorten it'))
    const { claude, sup } = relaunch()
    await sup.reconcileAfterRestart()
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'delivery.uncertain', text: 'Now shorten it', resend: 'none', messageSeq: lastUserSeq(run.id) })

    await expect(sup.resolveDelivery(run.id, 'resend')).rejects.toThrow('Start a new run to send it again')
    expect(sentMethods(claude)).toEqual([])
    expect(eventsOf(run.id).at(-1)?.type).toBe('delivery.uncertain')
    expect(await sup.resolveDelivery(run.id, 'dismiss')).toEqual({ ok: true })
    expect(eventsOf(run.id).at(-1)?.type).toBe('delivery.resolved')
  })

  it('codex: a fresh start opens a new thread and stores its id, with no thread/resume', async () => {
    const gone = (s: FakeAppServer, method: string) =>
      s.handlers.set(method, () => {
        const id = s.sent(method).at(-1)!['id']
        setImmediate(() => s.emitLine({ id, error: { code: -32600, message: 'thread not loaded: x' } }))
        return HOLD
      })
    // The thread is gone: the launch's reattach cannot resume it, nor the reconcile read it.
    const { adapter, servers } = codexWith('simple', (s) => {
      gone(s, 'thread/read')
      gone(s, 'thread/resume')
    })
    const run = await supervise({}).startRun('codex', msg('Summarize the repo'), { folder: root })
    db.prepare("UPDATE runs SET native_ref = 'thr-gone' WHERE id = ?").run(run.id)
    const sup = supervise({ codex: adapter })
    await sup.reconcileAfterRestart()
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'delivery.uncertain', text: 'Summarize the repo', resend: 'fresh', messageSeq: lastUserSeq(run.id) })

    expect(await sup.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    await waitFor(() => getRun(db, run.id)!.status === 'idle')
    const server = servers.at(-1)!
    // Only the launch's reattach tried the gone thread; the resend never resumes it.
    expect(server.sent('thread/resume').map((m) => (m['params'] as { threadId: string }).threadId)).toEqual(['thr-gone'])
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
      injectSkills: noSkills,
      binPath: '/fake/claude',
      env: {},
      newSessionId: () => '99999999-2222-4333-8444-555555555555',
      spawn: (_bin, a) => {
        args.push(a)
        return new FakeClaude(loadClaudeFixture('simple'))
      },
    })
    const run = await supervise({}).startRun('claude', msg('Draft the memo'), { folder: root })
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

describe('Reattach at launch: runs whose process outlived the last Orbit', () => {
  const soon = () => new Date(Date.now() + 1000).toISOString()
  const checkedAt = (runId: string) => (db.prepare('SELECT recovery_checked_at AS at FROM runs WHERE id = ?').get(runId) as { at: number | null }).at
  type Reattach = NonNullable<FakeAdapter['reattach']>

  /** A relaunch on the same database whose Claude adapter reattaches with `reattach`, its asks recorded. */
  function relaunch(reattach: Reattach, configure?: (claude: FakeAdapter) => void) {
    const claude = new FakeAdapter('claude')
    const asked: (RunConfig & { nativeRef: string })[] = []
    claude.reattach = (cfg, signal) => {
      asked.push(cfg)
      return reattach(cfg, signal)
    }
    configure?.(claude)
    const hooks: string[] = []
    const sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, {
      onTurnEnded: (r) => hooks.push(`ended:${r.id}`),
      onTurnCompleted: (r) => hooks.push(`completed:${r.id}`),
    })
    return { claude, sup, hooks, asked }
  }

  /** Live stand-in keepers' sockets, closed after each test. */
  const servers: Server[] = []
  afterEach(() => {
    for (const server of servers.splice(0)) server.close()
  })

  /**
   * A keeper folder as a keeper leaves it, one generation; `keeperPid` null leaves out its meta (it died before its
   * child started). A `live` keeper answers on its socket.
   */
  async function keeperFolder(runId: string, keeperPid: number | null, live = false): Promise<string> {
    const gen = newKeeperGen()
    const dir = keeperDir(runId, gen)
    mkdirSync(dir, { recursive: true })
    if (keeperPid !== null) {
      const meta = { keeperPid, childPid: null, runId, sessionId: 's', startedAt: new Date().toISOString(), protocol: 2 }
      writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta))
    }
    if (live) {
      mkdirSync(join(root, 'run'), { recursive: true })
      const server = createServer((s) => s.end())
      await new Promise<void>((r) => server.listen(keeperSocket(runId, gen), r))
      servers.push(server)
    }
    return dir
  }
  /** Above macOS's highest pid, so no process ever has it. */
  const DEAD_PID = 9_999_999

  it('a reattached run stays active with no interrupted event and no recovery.record', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    const before = eventsOf(run.id)
    const { claude, sup, hooks, asked } = relaunch(async () => 'attached')
    await sup.reconcileAfterRestart()

    expect(asked).toEqual([expect.objectContaining({ runId: run.id, nativeRef: `fake-${run.id}`, title: 'Fix the login bug' })])
    expect(getRun(db, run.id)).toMatchObject({ status: 'running', error: null })
    expect(eventsOf(run.id)).toEqual(before)
    expect(claude.callsOf('readHistory')).toEqual([])
    expect(hooks).toEqual([])
    expect(checkedAt(run.id)).toBeNull()
  })

  it('an effort picked while a run is being taken back reaches its session once it is back', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    const told: [string, string | null][] = []
    const { sup } = relaunch(
      async (cfg) => {
        // Picked mid-reattach: no session to tell yet, so only stored.
        db.prepare("UPDATE runs SET effort = 'max' WHERE id = ?").run(cfg.runId)
        return 'attached'
      },
      (c) => (c.setEffort = (runId, effort) => void told.push([runId, effort])),
    )
    await sup.reconcileAfterRestart()
    expect(told).toEqual([[run.id, 'max']])
    expect(getRun(db, run.id)?.effort).toBe('max')
  })

  it('a replayed run ends idle with its final message unlabeled', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    const { claude, sup, hooks } = relaunch(async (cfg) => {
      claude.emit(cfg.runId, { type: 'message', role: 'assistant', text: 'Fixed in auth.ts.', final: true })
      claude.emit(cfg.runId, { type: 'turn.completed' })
      return 'replayed'
    })
    await sup.reconcileAfterRestart()

    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: true, error: null })
    expect(eventsOf(run.id).slice(-2)).toEqual([
      { type: 'message', role: 'assistant', text: 'Fixed in auth.ts.', final: true },
      { type: 'turn.completed' },
    ])
    expect(eventsOf(run.id).some((e) => e.type === 'recovery.record' || (e.type === 'message' && e.recovered))).toBe(false)
    expect(claude.callsOf('readHistory')).toEqual([])
    expect(hooks).toEqual([`ended:${run.id}`, `completed:${run.id}`])
  })

  it('an idle keeper folder at launch is reattached, and one nothing takes back is cleaned once its keeper is gone', async () => {
    const idle = await supervise({}).startRun('claude', msg('Idle with jobs'), { folder: root })
    db.prepare("UPDATE runs SET status = 'idle' WHERE id = ?").run(idle.id)
    const refused = await supervise({}).startRun('claude', msg('Held by another Orbit'), { folder: root })
    db.prepare("UPDATE runs SET status = 'idle' WHERE id = ?").run(refused.id)
    const lost = await supervise({}).startRun('claude', msg('Keeper died'), { folder: root })
    db.prepare("UPDATE runs SET status = 'idle' WHERE id = ?").run(lost.id)
    const kept = await keeperFolder(idle.id, process.pid, true)
    const held = await keeperFolder(refused.id, process.pid, true)
    const dead = await keeperFolder(lost.id, DEAD_PID)
    const noRun = await keeperFolder('aaaaaaaa-0000-4000-8000-000000000001', DEAD_PID)
    const noMeta = await keeperFolder('aaaaaaaa-0000-4000-8000-000000000002', null)
    const liveNoRun = await keeperFolder('aaaaaaaa-0000-4000-8000-000000000003', process.pid, true)
    // A pid that runs, but not a keeper (the system gave it to another process): gone.
    const reused = await keeperFolder('aaaaaaaa-0000-4000-8000-000000000004', process.pid)

    const { sup, asked } = relaunch(async (cfg) => (cfg.runId === idle.id ? 'attached' : 'none'))
    await sup.reconcileAfterRestart()

    expect(asked.map((c) => c.runId).sort()).toEqual([idle.id, refused.id, lost.id].sort())
    expect(asked.find((c) => c.runId === idle.id)).toMatchObject({ nativeRef: `fake-${idle.id}`, title: 'Idle with jobs' })
    // The reattached folder is the adapter's; a live keeper nothing took back is left to end by itself.
    expect([kept, held, liveNoRun].map(existsSync)).toEqual([true, true, true])
    expect([dead, noRun, noMeta, reused].map(existsSync)).toEqual([false, false, false, false])
    expect([idle, refused, lost].map((r) => getRun(db, r.id)!.status)).toEqual(['idle', 'idle', 'idle'])
  })

  it('a replay that leaves the run active with no turn end and no process is settled from its record', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    const { claude, sup } = relaunch(
      async (cfg) => {
        // A keeper whose child never ran the turn (it never got the message): its replay ends no turn.
        claude.emit(cfg.runId, { type: 'heartbeat' })
        return 'replayed'
      },
      (c) => c.history.set(`fake-${run.id}`, { turns: [], lastActivityAt: null }),
    )
    await sup.reconcileAfterRestart()
    expect(claude.callsOf('readHistory')).toEqual([{ method: 'readHistory', nativeRef: `fake-${run.id}` }])
    expect(getRun(db, run.id)).toMatchObject({ status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'delivery.uncertain', text: 'Fix the login bug', resend: 'fresh', messageSeq: lastUserSeq(run.id) })
  })

  describe('a provider still starting at launch (its start has no time limit)', () => {
    /** A Claude adapter whose connection settles when the test says; `calls` counts what asked for it. */
    function slowStart() {
      const { promise: connecting, resolve: up, reject: fail } = deferred()
      connecting.catch(() => {})
      const calls = { connected: 0 }
      const connected = () => (calls.connected++, connecting)
      return { up, fail, connecting, calls, configure: (c: FakeAdapter) => Object.assign(c, { connected }) }
    }

    it('holds a run whose provider still starts after the launch wait, never settling it, and takes it back once it answers', async () => {
      const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
      const start = slowStart()
      vi.useFakeTimers()
      let claude!: FakeAdapter
      let sup!: RunSupervisor
      let asked!: unknown[]
      try {
        ;({ claude, sup, asked } = relaunch(async () => 'attached', start.configure))
        const done = sup.reconcileAfterRestart()
        await untilListed(() => start.calls.connected === 1)
        await vi.advanceTimersByTimeAsync(10_000)
        await done
        expect(asked).toEqual([])
        expect(claude.callsOf('readHistory')).toEqual([])
        expect(getRun(db, run.id)).toMatchObject({ status: 'running', error: providerStartingMessage('Claude') })
        expect(eventsOf(run.id).some((e) => e.type === 'recovery.record' || e.type === 'delivery.uncertain')).toBe(false)
        // A send meanwhile checks again, waiting as long as launch did, and is refused with that, nothing sent.
        const refused = expect(sup.continueRun(run.id, msg('and the logout one'))).rejects.toThrow(providerStartingMessage('Claude'))
        await vi.advanceTimersByTimeAsync(10_000)
        await refused
        expect(claude.calls.map((c) => c.method).filter((m) => m === 'send' || m === 'resume')).toEqual([])
      } finally {
        vi.useRealTimers()
      }
      // Taken back as soon as the provider answers, with no recheck: its first reattach, since neither the launch nor
      // the send's check got that far while it started.
      start.up()
      await waitUntil(() => expect(getRun(db, run.id)).toMatchObject({ status: 'running', error: null }))
      expect(asked).toHaveLength(1)
    })

    it('a held run whose provider comes up but another Orbit holds it is then held for that, and says so', async () => {
      const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
      const start = slowStart()
      const KEPT = 'This session is still running in the background (keeper pid 42), and Orbit could not take it back: another client is attached.'
      vi.useFakeTimers()
      let sup!: RunSupervisor
      try {
        ;({ sup } = relaunch(async () => 'none', (c) => {
          start.configure(c)
          Object.assign(c, { unreachable: async () => KEPT })
        }))
        const done = sup.reconcileAfterRestart()
        await untilListed(() => start.calls.connected === 1)
        await vi.advanceTimersByTimeAsync(10_000)
        await done
      } finally {
        vi.useRealTimers()
      }
      expect(getRun(db, run.id)!.error).toBe(providerStartingMessage('Claude'))
      start.up()
      await waitUntil(() => expect(getRun(db, run.id)).toMatchObject({ status: 'running', error: KEPT }))
      // A send is refused as held by another Orbit now, not as still starting.
      await expect(sup.continueRun(run.id, msg('and the logout one'))).rejects.toThrow(processAwayMessage())
    })

    it("times a reattach's 10 s from the connection, not from the provider's start", async () => {
      const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
      const start = slowStart()
      vi.useFakeTimers()
      let sup!: RunSupervisor
      try {
        // A reattach that connects first, as Codex's does, then takes 9 s to answer.
        ;({ sup } = relaunch(async () => (await start.connecting, await new Promise((r) => setTimeout(r, 9_000)), 'attached'), start.configure))
        const done = sup.reconcileAfterRestart()
        await untilListed(() => start.calls.connected === 1)
        await vi.advanceTimersByTimeAsync(9_000)
        start.up()
        await vi.advanceTimersByTimeAsync(9_500)
        await done
      } finally {
        vi.useRealTimers()
      }
      expect(getRun(db, run.id)).toMatchObject({ status: 'running', error: null })
    })

    it('settles a run whose provider failed to start from its record, saying why', async () => {
      const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
      const start = slowStart()
      start.fail(new Error('codex app-server exited (code 1) before it answered'))
      const { claude, sup, asked } = relaunch(async () => 'attached', start.configure)
      await sup.reconcileAfterRestart()
      expect(asked).toEqual([])
      // Its record could not be read either (the provider is not up): left interrupted, read again next launch.
      expect(claude.callsOf('readHistory')).toEqual([])
      expect(getRun(db, run.id)).toMatchObject({ status: 'interrupted' })
      expect(eventsOf(run.id)).toContainEqual({ type: 'recovery.record', record: 'unreadable' })
    })
  })

  it('a run whose process still runs out of reach keeps its status, says so, is held, and is not reconciled', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    const timedOut = await supervise({}).startRun('claude', msg('Fix the logout bug'), { folder: root })
    const dir = await keeperFolder(run.id, process.pid, true)
    const whys: (string | undefined)[] = []
    vi.useFakeTimers()
    let claude!: FakeAdapter
    let sup!: RunSupervisor
    let asked!: unknown[]
    try {
      ;({ claude, sup, asked } = relaunch((cfg) => (cfg.runId === timedOut.id ? new Promise(() => {}) : Promise.resolve('none'))))
      Object.assign(claude, {
        unreachable: async (runId: string, why?: string) => {
          whys.push(why)
          return `This session is still running in the background (keeper pid 42), and Orbit could not take it back: ${runId === run.id ? 'another client is attached' : why}.`
        },
      })
      let settled = false
      const done = sup.reconcileAfterRestart().then(() => (settled = true))
      await untilListed(() => asked.length === 2)
      await vi.advanceTimersByTimeAsync(10_000)
      await done
      expect(settled).toBe(true)
    } finally {
      vi.useRealTimers()
    }
    expect(whys.sort()).toEqual([undefined, `Reattach timed out after 10000 ms`].sort())
    expect(claude.callsOf('readHistory')).toEqual([])
    expect(getRun(db, run.id)).toMatchObject({ status: 'running', error: expect.stringContaining('still running in the background (keeper pid 42)') })
    expect(getRun(db, timedOut.id)).toMatchObject({ status: 'running', error: expect.stringContaining('Reattach timed out') })
    expect(eventsOf(run.id).some((e) => e.type === 'recovery.record' || e.type === 'delivery.uncertain')).toBe(false)
    // Its keeper's folder stays for the next Orbit that can take it back.
    expect(existsSync(dir)).toBe(true)
  })

  /**
   * A relaunch where `run`'s keeper runs on, held by another Orbit, while `held.now`: reattach takes nothing and
   * unreachable says so. Once not held, reattach is `free()`'s and unreachable finds nothing.
   */
  function heldRelaunch(run: { id: string }, free: Reattach, awayRecheckMs?: number) {
    const held = { now: true }
    const claude = new FakeAdapter('claude')
    const asked: string[] = []
    claude.reattach = (cfg, signal) => {
      asked.push(cfg.runId)
      return held.now ? Promise.resolve('none') : free(cfg, signal)
    }
    Object.assign(claude, {
      unreachable: async (runId: string) =>
        held.now && runId === run.id ? 'This session is still running in the background (keeper pid 42), and Orbit could not take it back: another client is attached.' : null,
    })
    const hooks: string[] = []
    const sup = new RunSupervisor(
      db,
      { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') },
      () => {},
      { onTurnEnded: (r) => hooks.push(`ended:${r.id}`), onTurnCompleted: (r) => hooks.push(`completed:${r.id}`) },
      awayRecheckMs === undefined ? {} : { awayRecheckMs },
    )
    return { claude, sup, held, asked, hooks }
  }

  it('a run held as still running out of reach is live for its session tools until nothing of it runs', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    const { claude, sup, held } = heldRelaunch(run, async () => 'none', 60_000)
    await sup.reconcileAfterRestart()
    // No process of this Orbit's runs it, but its turn goes on where the launch could not reach: its calls are its own.
    expect(claude.runsAgent(run.id)).toBe(false)
    expect(sup.agentLive(run.id)).toBe(true)
    held.now = false
    await sup.recheckAway()
    expect(sup.agentLive(run.id)).toBe(false)
    sup.closeForQuit()
  })

  it('a send, interrupt or answer on a run another Orbit holds is refused with a clear error, changing nothing', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    const pending = openPending(db, run.id, { providerRequestId: 'req-1', kind: 'approval', prompt: { tool_name: 'Bash' } })
    const { claude, sup, held } = heldRelaunch(run, async () => 'attached')
    await sup.reconcileAfterRestart()
    const before = { run: getRun(db, run.id), events: eventsOf(run.id) }
    expect(before.run).toMatchObject({ status: 'running', error: expect.stringContaining('another client is attached') })

    const away = /still running in the background in another Orbit; try again once it lets go/
    await expect(sup.interrupt(run.id)).rejects.toThrow(away)
    await expect(sup.answer(pending.id, { kind: 'approval', decision: 'accept' })).rejects.toBeInstanceOf(ProcessAwayError)
    await expect(sup.continueRun(run.id, msg('One more thing'))).rejects.toThrow(away)
    expect(getRun(db, run.id)).toEqual(before.run)
    expect(eventsOf(run.id)).toEqual(before.events)
    expect(getPending(db, pending.id)).toMatchObject({ state: 'open' })
    expect(claude.calls.filter((c) => c.method !== 'readHistory')).toEqual([])

    // Once the other Orbit lets go, the run is taken back first and the answer goes through.
    held.now = false
    expect(await sup.answer(pending.id, { kind: 'approval', decision: 'accept' })).toEqual({ ok: true })
    expect(claude.callsOf('answer')).toEqual([expect.objectContaining({ providerRequestId: 'req-1' })])
    expect(getRun(db, run.id)!.error).toBeNull()
  })

  it('a send on a run another Orbit holds that no launch check found is refused recording nothing, and is checked again until taken back', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    db.prepare("UPDATE runs SET status = 'idle' WHERE id = ?").run(run.id)
    // No launch check counted it away (its unreachable timed out at launch, say): only a resume would meet its keeper.
    // The adapter still counts it as held (its unreachable answered once the check had given up).
    const { claude, sup, held, asked } = heldRelaunch(run, async () => 'attached', 20)
    claude.live.add(run.id)
    const resume = claude.resume.bind(claude)
    claude.resume = async (cfg) => {
      if (held.now) throw new ProcessAwayError(processAwayMessage(42))
      return resume(cfg)
    }
    const before = { run: getRun(db, run.id), events: eventsOf(run.id) }

    await expect(sup.continueRun(run.id, msg('One more thing'))).rejects.toBeInstanceOf(ProcessAwayError)
    // Nothing recorded; the run shows why, as one the launch check found away does.
    expect(getRun(db, run.id)).toEqual({ ...before.run, error: expect.stringContaining('still running in the background (keeper pid 42)') })
    expect(eventsOf(run.id)).toEqual(before.events)
    expect(claude.callsOf('send')).toEqual([])

    // Checked again with the runs another Orbit holds, until taken back.
    const tries = asked.length
    await vi.waitFor(() => expect(asked.length).toBeGreaterThan(tries + 1), { timeout: 3000 })
    held.now = false
    await sup.recheckAway()
    const settled = asked.length
    await new Promise((r) => setTimeout(r, 80))
    expect(asked.length).toBe(settled)
    await sup.continueRun(run.id, msg('One more thing'))
    expect(claude.callsOf('send')).toEqual([expect.objectContaining({ text: 'One more thing' })])
    expect(getRun(db, run.id)).toMatchObject({ status: 'running', error: null })
  })

  it('marking a held run away sets only its error: an ended run keeps its end time and its open requests', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    db.prepare("UPDATE runs SET status = 'completed', ended_at = 1700000000000 WHERE id = ?").run(run.id)
    const pending = openPending(db, run.id, { providerRequestId: 'req-held', kind: 'approval', prompt: { tool_name: 'Bash' } })
    const { claude, sup } = heldRelaunch(run, async () => 'attached')
    claude.resume = async () => {
      throw new ProcessAwayError(processAwayMessage(42))
    }
    await expect(sup.continueRun(run.id, msg('One more thing'))).rejects.toBeInstanceOf(ProcessAwayError)
    const after = db.prepare('SELECT status, ended_at, error FROM runs WHERE id = ?').get(run.id) as { status: string; ended_at: number; error: string }
    expect(after).toMatchObject({ status: 'completed', ended_at: 1700000000000 })
    expect(after.error).toContain('still running in the background')
    expect(getPending(db, pending.id)?.state).toBe('open')
  })

  it('a send or a voice hold that finds the run held by another Orbit shows why on the run and tells the board, until taken back', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    db.prepare("UPDATE runs SET status = 'idle' WHERE id = ?").run(run.id)
    const why = 'This session is still running in the background (keeper pid 42), and Orbit could not take it back: another client is attached.'
    for (const via of ['send', 'voice'] as const) {
      db.prepare('UPDATE runs SET error = NULL WHERE id = ?').run(run.id)
      const held = { now: true }
      const claude = new FakeAdapter('claude')
      claude.reattach = async () => (held.now ? 'none' : 'attached')
      Object.assign(claude, { unreachable: async () => (held.now ? why : null) })
      const resume = claude.resume.bind(claude)
      claude.resume = async (cfg) => {
        if (held.now) throw new ProcessAwayError(processAwayMessage(42))
        return resume(cfg)
      }
      const told: string[] = []
      const sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => told.push(getRun(db, run.id)!.error ?? 'no error'), {}, { awayRecheckMs: 60_000 })
      const refused = via === 'send' ? sup.continueRun(run.id, msg('One more thing')) : sup.holdForVoice(run.id, `fake-${run.id}`)
      await expect(refused).rejects.toBeInstanceOf(ProcessAwayError)
      const shown = getRun(db, run.id)!.error
      expect(shown, via).toMatch(/still running in the background/)
      expect(told, via).toContain(shown)
      expect(getRun(db, run.id)!.status, via).toBe('idle')
      // Taken back at the next check: the error it showed goes.
      held.now = false
      await sup.recheckAway()
      expect(getRun(db, run.id)!.error, via).toBeNull()
      sup.closeForQuit()
    }
  })

  it('a dead keeper folder nothing took back goes at launch with its handled-line cursor, so no later folder of that name replays as handled', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    db.prepare("UPDATE runs SET status = 'idle' WHERE id = ?").run(run.id)
    const dir = await keeperFolder(run.id, DEAD_PID)
    const gen = dir.split('/').at(-1)!
    keeperStateStore(db).commit(run.id, () => ({ gen, n: 3 }))
    const { sup } = relaunch(async () => 'none')
    await sup.reconcileAfterRestart()
    expect(existsSync(dir)).toBe(false)
    expect((keeperStateStore(db).read(run.id) as { handled: Record<string, number> }).handled).toEqual({})
  })

  it('a run another Orbit holds is checked again on a timer, and settles once its keeper ended, replayed', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    let claude!: FakeAdapter
    const relaunched = heldRelaunch(
      run,
      async (cfg) => {
        claude.emit(cfg.runId, { type: 'message', role: 'assistant', text: 'Finished elsewhere.', final: true })
        claude.emit(cfg.runId, { type: 'turn.completed' })
        return 'replayed'
      },
      20,
    )
    claude = relaunched.claude
    const { sup, held, asked, hooks } = relaunched
    await sup.reconcileAfterRestart()
    await new Promise((r) => setTimeout(r, 80))
    expect(getRun(db, run.id)).toMatchObject({ status: 'running' })
    expect(asked.length).toBeGreaterThan(1)

    held.now = false
    await vi.waitFor(() => expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: true, error: null }), { timeout: 3000 })
    expect(eventsOf(run.id).slice(-2)).toEqual([
      { type: 'message', role: 'assistant', text: 'Finished elsewhere.', final: true },
      { type: 'turn.completed' },
    ])
    expect(hooks).toEqual([`ended:${run.id}`, `completed:${run.id}`])
    // Settled: no longer checked.
    const tries = asked.length
    await new Promise((r) => setTimeout(r, 80))
    expect(asked.length).toBe(tries)
  })

  /** A run another Orbit held, now free with nothing to replay, whose record read waits until `release`. */
  async function settlingSlowly() {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    const { claude, sup, held } = heldRelaunch(run, async () => 'none')
    await sup.reconcileAfterRestart()
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const reading = { now: false }
    claude.readHistory = async () => {
      reading.now = true
      await gate
      return null
    }
    held.now = false
    return { run, claude, sup, reading, release }
  }

  it('a send while a run another Orbit held is still being settled waits for it, and the settlement never ends the new turn', async () => {
    const { run, claude, sup, reading, release } = await settlingSlowly()
    const check = sup.recheckAway()
    await vi.waitFor(() => expect(reading.now).toBe(true))
    const sent = sup.continueRun(run.id, msg('One more thing'))
    await new Promise((r) => setTimeout(r, 50))
    expect(claude.callsOf('send')).toEqual([])
    release()
    await check
    await sent
    expect(claude.callsOf('send')).toHaveLength(1)
    expect(getRun(db, run.id)).toMatchObject({ status: 'running', error: null })
    expect(eventsOf(run.id).at(-1)).toMatchObject({ type: 'message', role: 'user', text: 'One more thing' })
  })

  it('a quit that begins while a send waits on a run another Orbit held refuses the send, recording nothing', async () => {
    const { run, claude, sup, reading, release } = await settlingSlowly()
    const sent = sup.continueRun(run.id, msg('One more thing'))
    await vi.waitFor(() => expect(reading.now).toBe(true))
    sup.closeForQuit()
    release()
    await expect(sent).rejects.toThrow(QUITTING)
    expect(claude.callsOf('send')).toEqual([])
    expect(eventsOf(run.id).some((e) => e.type === 'message' && e.text === 'One more thing')).toBe(false)
  })

  it('a run another Orbit held whose keeper died with nothing to replay is settled from its record', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    const { claude, sup, held } = heldRelaunch(run, async () => 'none', 20)
    claude.history.set(`fake-${run.id}`, {
      turns: [{ userText: 'Fix the login bug', status: 'completed', assistantFinal: 'Fixed.', startedAt: null, endedAt: soon() }],
      lastActivityAt: soon(),
    })
    await sup.reconcileAfterRestart()
    expect(claude.callsOf('readHistory')).toEqual([])
    held.now = false
    await vi.waitFor(() => expect(getRun(db, run.id)).toMatchObject({ status: 'idle', error: null }), { timeout: 3000 })
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'message', role: 'assistant', text: 'Fixed.', final: true, recovered: true, replayed: true })
  })

  it('a run that cannot reattach keeps today’s behaviour: reconciled from its record', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    const failed = await supervise({}).startRun('claude', msg('Fix the logout bug'), { folder: root })
    const { claude, sup, asked } = relaunch(
      async (cfg) => {
        if (cfg.runId === failed.id) throw new Error('keeper protocol 2')
        return 'none'
      },
      (c) => {
        c.history.set(`fake-${run.id}`, {
          turns: [{ userText: 'Fix the login bug', status: 'completed', assistantFinal: 'Fixed.', startedAt: null, endedAt: soon() }],
          lastActivityAt: soon(),
        })
        c.history.set(`fake-${failed.id}`, {
          turns: [{ userText: 'Fix the logout bug', status: 'in_progress', assistantFinal: null, startedAt: null, endedAt: null }],
          lastActivityAt: soon(),
        })
      },
    )
    await sup.reconcileAfterRestart()

    expect(asked.map((c) => c.runId).sort()).toEqual([run.id, failed.id].sort())
    expect(claude.callsOf('readHistory').map((c) => c.nativeRef).sort()).toEqual([`fake-${run.id}`, `fake-${failed.id}`].sort())
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: true, error: null })
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'message', role: 'assistant', text: 'Fixed.', final: true, recovered: true, replayed: true })
    expect(getRun(db, failed.id)).toMatchObject({ status: 'interrupted', error: CLOSED_WHILE_ACTIVE })
  })

  it('a reattach timeout is aborted, so the adapter takes nothing back late, and falls back to reconcile', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    let signal: AbortSignal | undefined
    vi.useFakeTimers()
    try {
      const { claude, sup } = relaunch(
        (_cfg, s) => {
          signal = s
          return new Promise(() => {})
        },
        (c) =>
          c.history.set(`fake-${run.id}`, {
            turns: [{ userText: 'Fix the login bug', status: 'completed', assistantFinal: 'Fixed.', startedAt: null, endedAt: soon() }],
            lastActivityAt: soon(),
          }),
      )
      let settled = false
      const done = sup.reconcileAfterRestart().then(() => (settled = true))
      await untilListed(() => signal !== undefined)
      await vi.advanceTimersByTimeAsync(9_999)
      expect(settled).toBe(false)
      expect(signal?.aborted).toBe(false)
      expect(claude.callsOf('readHistory')).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(signal?.aborted).toBe(true)
      await done
      expect(claude.callsOf('readHistory')).toEqual([{ method: 'readHistory', nativeRef: `fake-${run.id}` }])
    } finally {
      vi.useRealTimers()
    }
    expect(getRun(db, run.id)).toMatchObject({ status: 'idle', hasOutput: true })
    expect(eventsOf(run.id).at(-1)).toEqual({ type: 'message', role: 'assistant', text: 'Fixed.', final: true, recovered: true, replayed: true })
  })

  it('a run an earlier launch interrupted, taken back from its keeper, is not checked against its record again', async () => {
    const run = await supervise({}).startRun('claude', msg('Fix the login bug'), { folder: root })
    db.prepare('UPDATE runs SET status = ?, error = ? WHERE id = ?').run('interrupted', CLOSED_WHILE_ACTIVE, run.id)
    await keeperFolder(run.id, process.pid, true)
    const { claude, sup, asked } = relaunch(async () => 'attached')
    await sup.reconcileAfterRestart()
    expect(asked.map((c) => c.runId)).toEqual([run.id])
    expect(claude.callsOf('readHistory')).toEqual([])
    expect(checkedAt(run.id)).not.toBeNull()
  })
})
