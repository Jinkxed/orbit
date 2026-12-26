// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { openDb } from '../../../src/main/store/db'
import { getRun, listEventsForRun } from '../../../src/main/store/runs'
import { WriterHeldError } from '../../../src/main/providers/types'
import { RunSupervisor } from '../../../src/main/supervisor'
import { isObserved } from '../../../src/shared/outside'
import { TERMINAL_ALREADY_HOLDS, TERMINAL_BUSY, TERMINAL_CANCELLED, TERMINAL_CODEX_APP, TERMINAL_HOLDS } from '../../../src/shared/terminal'
import { msg } from '../helpers'
import type { TerminalManager } from '../../../src/main/terminal/manager'
import { SessionTerminals } from '../../../src/main/terminal/sessionTerminals'

let root: string
let db: DatabaseSync
let claude: FakeAdapter
let codex: FakeAdapter
let sup: RunSupervisor

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-term-sup-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  claude = new FakeAdapter('claude')
  codex = new FakeAdapter('codex')
  codex.terminalShares = true
  sup = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** A run whose first turn has ended: idle, with a session. */
async function idleRun(adapter: FakeAdapter) {
  const run = await sup.startRun(adapter.provider, msg('Work on it'), { folder: root })
  adapter.emit(run.id, { type: 'turn.completed' })
  await vi.waitFor(() => expect(getRun(db, run.id)?.status).toBe('idle'))
  return getRun(db, run.id)!
}

describe('RunSupervisor terminals', () => {
  it('opens a shared TUI (Codex) on the session as it is: no hold, no step aside, sends still go', async () => {
    const run = await idleRun(codex)
    const launch = await sup.openTerminal(run.id)
    expect(launch).toEqual({ file: '/fake/codex', args: ['resume', run.nativeRef], env: { FAKE: '1' }, end: expect.any(Function) })
    expect(codex.steppedAside).toEqual([])
    expect(sup.terminalHolds(run.id)).toBe(false)
    await sup.continueRun(run.id, msg('and this'))
    expect(codex.callsOf('send').map((c) => c.text)).toContain('and this')
  })

  it('holds the Codex connection across a terminal join and relay startup, then releases it', async () => {
    const run = await idleRun(codex)
    const other = await idleRun(codex)
    let ready!: () => void
    codex.beforeResume = () => { expect(sup.codexLaunchPending(run.id)).toBe(true) }
    codex.beforeTerminalLaunch = () => new Promise<void>((resolve) => (ready = resolve))
    const opening = sup.openTerminal(run.id)
    await vi.waitFor(() => expect(ready).toBeTypeOf('function'))
    expect(sup.codexLaunchPending(other.id)).toBe(true)
    ready()
    await opening
    expect(sup.codexLaunchPending(other.id)).toBe(false)
  })

  it('only the send that owns a resume can ignore that send during a server refresh', async () => {
    const run = await idleRun(codex)
    let checked = false
    codex.beforeResume = () => {
      expect(sup.codexLaunchPending(run.id, codex.signals.get(run.id))).toBe(false)
      expect(sup.codexLaunchPending(run.id)).toBe(true)
      checked = true
    }
    await sup.continueRun(run.id, msg('next turn'))
    expect(checked).toBe(true)
    expect(sup.codexLaunchPending(run.id)).toBe(false)
  })

  it('takes a one-writer session (Claude) for the terminal: Orbit steps aside first, and sends are refused while it holds', async () => {
    const run = await idleRun(claude)
    let held = false
    claude.beforeStepAside = () => void (held = sup.terminalHolds(run.id))
    const launch = await sup.openTerminal(run.id)
    expect(held).toBe(true)
    expect(claude.steppedAside).toEqual([run.id])
    expect(launch.args).toEqual(['resume', run.nativeRef])
    await expect(sup.continueRun(run.id, msg('from the composer'))).rejects.toThrow(TERMINAL_HOLDS)
    expect(claude.callsOf('send').map((c) => c.text)).not.toContain('from the composer')
    await expect(sup.openTerminal(run.id)).rejects.toThrow(TERMINAL_ALREADY_HOLDS)
  })

  it('refuses while Orbit runs a turn in the session', async () => {
    const run = await sup.startRun('claude', msg('Work on it'), { folder: root })
    await expect(sup.openTerminal(run.id)).rejects.toThrow(TERMINAL_BUSY)
    expect(sup.terminalHolds(run.id)).toBe(false)
    expect(claude.steppedAside).toEqual([])
  })

  it('refuses while a message is on its way to the session, before the turn it starts shows', async () => {
    const run = await idleRun(claude)
    let land!: () => void
    claude.beforeResume = () => new Promise<void>((r) => (land = r))
    const sending = sup.continueRun(run.id, msg('on its way'))
    await vi.waitFor(() => expect(land).toBeTypeOf('function'))
    await expect(sup.openTerminal(run.id)).rejects.toThrow(TERMINAL_BUSY)
    expect(sup.terminalHolds(run.id)).toBe(false)
    land()
    await sending
  })

  it('Stop and the terminal never meet: no Stop while the terminal holds the session, no terminal while a Stop runs', async () => {
    const run = await idleRun(claude)
    await sup.openTerminal(run.id)
    await expect(sup.interrupt(run.id)).rejects.toThrow(TERMINAL_HOLDS)
    await sup.releaseTerminal(run.id)

    let stopped!: () => void
    claude.beforeInterruptResolves = () => new Promise<void>((r) => (stopped = r))
    const stopping = sup.interrupt(run.id)
    await vi.waitFor(() => expect(stopped).toBeTypeOf('function'))
    await expect(sup.openTerminal(run.id)).rejects.toThrow(TERMINAL_BUSY)
    stopped()
    await stopping
  })

  it('drops the hold when stepping aside fails, so Orbit can send again', async () => {
    const run = await idleRun(claude)
    claude.beforeStepAside = () => {
      throw new Error('still running out of reach')
    }
    await expect(sup.openTerminal(run.id)).rejects.toThrow('still running out of reach')
    expect(sup.terminalHolds(run.id)).toBe(false)
    await sup.continueRun(run.id, msg('next'))
    expect(claude.callsOf('send').map((c) => c.text)).toContain('next')
  })

  it('a cancelled start stops waiting on the step aside at once, rejects with why, and leaves the session Orbit’s', async () => {
    const run = await idleRun(claude)
    const abort = new AbortController()
    let signalled: AbortSignal | undefined
    // A step aside that waits on a child finishing its turn until the start is cancelled, as Claude's does.
    claude.beforeStepAside = (_id, signal) => {
      signalled = signal
      return new Promise<void>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)))
    }
    const opening = sup.openTerminal(run.id, abort.signal)
    await vi.waitFor(() => expect(signalled).toBe(abort.signal))
    expect(sup.terminalHolds(run.id)).toBe(true)
    abort.abort(new Error('cancelled here'))
    await expect(opening).rejects.toThrow('cancelled here')
    expect(sup.terminalHolds(run.id)).toBe(false)
    expect(isObserved(getRun(db, run.id)!)).toBe(false)
    await sup.continueRun(run.id, msg('still here'))
    expect(claude.callsOf('send').map((c) => c.text)).toContain('still here')
  })

  it('a cancelled start keeps the hold until the adapter has given the session back, so nothing meets it half way', async () => {
    const run = await idleRun(claude)
    const abort = new AbortController()
    let givenBack!: () => void
    // Cancelled, it takes a moment to give the session back (Claude restoring its released child).
    claude.beforeStepAside = (_id, signal) =>
      new Promise<void>((_, reject) => signal?.addEventListener('abort', () => (givenBack = () => reject(signal.reason))))
    const opening = sup.openTerminal(run.id, abort.signal)
    let settled = false
    void opening.catch(() => {}).finally(() => (settled = true))
    await vi.waitFor(() => expect(sup.terminalHolds(run.id)).toBe(true))
    abort.abort(new Error('cancelled here'))
    await new Promise((r) => setTimeout(r, 20))
    expect(settled).toBe(false)
    expect(sup.terminalHolds(run.id)).toBe(true)
    await expect(sup.continueRun(run.id, msg('too soon'))).rejects.toThrow(TERMINAL_HOLDS)
    givenBack()
    await expect(opening).rejects.toThrow('cancelled here')
    expect(sup.terminalHolds(run.id)).toBe(false)
  })

  it('a start cancelled as the step aside finished still lets the session go', async () => {
    const run = await idleRun(claude)
    const abort = new AbortController()
    claude.beforeStepAside = () => abort.abort(new Error('cancelled here'))
    await expect(sup.openTerminal(run.id, abort.signal)).rejects.toThrow('cancelled here')
    expect(sup.terminalHolds(run.id)).toBe(false)
    await sup.continueRun(run.id, msg('back to Orbit'))
    expect(claude.callsOf('send').map((c) => c.text)).toContain('back to Orbit')
  })

  it('a launch that comes back after its cancel is ended at once, with what it set up, so no terminal is counted that never opened', async () => {
    const run = await idleRun(codex)
    let launched!: () => void
    // Codex's launch waits on its app-server.
    codex.beforeTerminalLaunch = () => new Promise<void>((r) => (launched = r))
    const abort = new AbortController()
    const opening = sup.openTerminal(run.id, abort.signal)
    await vi.waitFor(() => expect(launched).toBeTypeOf('function'))
    abort.abort(new Error('cancelled here'))
    await expect(opening).rejects.toThrow('cancelled here')
    expect(codex.terminalsEnded).toEqual([])
    expect(sup.codexLaunchPending(run.id)).toBe(false)
    launched()
    await vi.waitFor(() => expect(codex.terminalsEnded).toEqual([run.nativeRef]))
    expect(codex.launchesEnded).toEqual([run.nativeRef])
    expect(codex.terminalsLaunched).toEqual([run.nativeRef])
  })

  it('a start cancelled before it began takes nothing', async () => {
    const run = await idleRun(claude)
    const abort = new AbortController()
    abort.abort(new Error('cancelled here'))
    await expect(sup.openTerminal(run.id, abort.signal)).rejects.toThrow('cancelled here')
    expect(claude.steppedAside).toEqual([])
    expect(sup.terminalHolds(run.id)).toBe(false)
  })

  it('a cancelled Codex start stops waiting on joining the thread', async () => {
    const run = await idleRun(codex)
    codex.beforeResume = () => new Promise<void>(() => {})
    const before = codex.callsOf('resume').length
    const abort = new AbortController()
    const opening = sup.openTerminal(run.id, abort.signal)
    await vi.waitFor(() => expect(codex.callsOf('resume').length).toBe(before + 1))
    // The resume is shared with any send meanwhile: the terminal's cancel stops only its own wait, never the resume.
    expect(codex.signals.get(run.id)).toBeUndefined()
    abort.abort(new Error('cancelled here'))
    await expect(opening).rejects.toThrow('cancelled here')
  })

  it('reads the session as continued in a terminal while the TUI holds it, so the thread follows its turns', async () => {
    const run = await idleRun(claude)
    await sup.openTerminal(run.id)
    expect(isObserved(getRun(db, run.id)!)).toBe(true)
    expect(getRun(db, run.id)!.outside?.startedIn).toBe('terminal')
  })

  it('once the TUI ends, drives the session again at once, with what it wrote read in and no quiet wait', async () => {
    const run = await idleRun(claude)
    await sup.openTerminal(run.id)
    // The TUI wrote a turn just now: a reply's takeover would wait out the quiet time, but the TUI has ended.
    const now = new Date().toISOString()
    claude.history.set(run.nativeRef!, {
      turns: [{ userText: 'from the TUI', status: 'completed', assistantFinal: 'done there', startedAt: now, endedAt: now }],
      lastActivityAt: now,
    })
    await sup.releaseTerminal(run.id)
    // What the TUI wrote is in the run's log.
    const texts = listEventsForRun(db, run.id).flatMap((e) => (e.type === 'message' ? [e.text] : []))
    expect(texts).toEqual(expect.arrayContaining(['from the TUI', 'done there']))
    expect(sup.terminalHolds(run.id)).toBe(false)
    expect(isObserved(getRun(db, run.id)!)).toBe(false)
    expect(claude.callsOf('readHistory').map((c) => c.nativeRef)).toContain(run.nativeRef)
    await sup.continueRun(run.id, msg('back in Orbit'))
    expect(claude.callsOf('send').map((c) => c.text)).toContain('back in Orbit')
  })

  it('a turn the TUI left open when it ended (closed or crashed mid-turn) does not leave the run working', async () => {
    const run = await idleRun(claude)
    await sup.openTerminal(run.id)
    const now = new Date().toISOString()
    claude.history.set(run.nativeRef!, {
      turns: [{ userText: 'cut short', status: 'in_progress', assistantFinal: null, startedAt: now, endedAt: null }],
      lastActivityAt: now,
    })
    await sup.releaseTerminal(run.id)
    expect(getRun(db, run.id)!.status).toBe('idle')
    expect(isObserved(getRun(db, run.id)!)).toBe(false)
  })

  it('joins a Codex thread it drives before the TUI does, so it hears the TUI’s turns', async () => {
    const run = await idleRun(codex)
    const before = codex.callsOf('resume').length
    await sup.openTerminal(run.id)
    expect(codex.callsOf('resume').slice(before).map((c) => c.cfg.nativeRef)).toEqual([run.nativeRef])
  })

  it('tells the adapter each time a terminal on its session ends, held or shared', async () => {
    const ended: string[] = []
    for (const adapter of [codex, claude]) (adapter as { terminalEnded?: (ref: string) => void }).terminalEnded = (ref) => void ended.push(ref)
    const shared = await idleRun(codex)
    await sup.openTerminal(shared.id)
    await sup.releaseTerminal(shared.id)
    const held = await idleRun(claude)
    await sup.openTerminal(held.id)
    await sup.releaseTerminal(held.id)
    expect(ended).toEqual([shared.nativeRef, held.nativeRef])
  })

  it('refuses a Codex thread the Codex app holds: its own server would write it beside Orbit’s', async () => {
    const run = await idleRun(codex)
    codex.sendError = new WriterHeldError('thread already has an active writer')
    await expect(sup.continueRun(run.id, msg('more'))).rejects.toBeInstanceOf(WriterHeldError)
    await expect(sup.openTerminal(run.id)).rejects.toThrow(TERMINAL_CODEX_APP)
  })
})

describe('SessionTerminals.open', () => {
  it("ends what the launch set up (Codex's relay) when its terminal ends, then lets the session go", async () => {
    const run = await idleRun(codex)
    const order: string[] = []
    let release!: () => void
    const terminals = {
      find: () => undefined,
      open: vi.fn((_key: string, _kind: string, _spec: unknown, _size: unknown, onEnd: () => void) => {
        release = onEnd
        return { id: 't1', key: 'k', kind: 'agent', running: true }
      }),
    } as unknown as TerminalManager
    const supervisor = {
      openTerminal: async (id: string, signal?: AbortSignal) => ({ ...(await sup.openTerminal(id, signal)), end: () => void order.push('end') }),
      releaseTerminal: async () => void order.push('release'),
    }
    const panel = new SessionTerminals({ db, supervisor, terminals })
    await panel.open({ type: 'run', id: run.id }, 'agent', { cols: 80, rows: 24 })
    expect(order).toEqual([])
    release()
    expect(order).toEqual(['end', 'release'])
  })

  it("ends what the launch set up when its start is cancelled as the launch came back, then lets the session go", async () => {
    const run = await idleRun(codex)
    const order: string[] = []
    let comeBack!: () => void
    const terminals = { find: () => undefined, open: vi.fn() } as unknown as TerminalManager
    const supervisor = {
      openTerminal: async (id: string, signal?: AbortSignal) => {
        const launch = await sup.openTerminal(id, signal)
        await new Promise<void>((r) => (comeBack = r))
        return { ...launch, end: () => void order.push('end') }
      },
      releaseTerminal: async () => void order.push('release'),
    }
    const panel = new SessionTerminals({ db, supervisor, terminals })
    const ref = { type: 'run' as const, id: run.id }
    const opening = panel.open(ref, 'agent', { cols: 80, rows: 24 })
    await vi.waitFor(() => expect(comeBack).toBeTypeOf('function'))
    // Cancelled while the launch is coming back: the start sees it only once the launch is in hand.
    panel.cancel(ref)
    comeBack()
    await expect(opening).rejects.toThrow(TERMINAL_CANCELLED)
    expect(order).toEqual(['end', 'release'])
    expect(terminals.open).not.toHaveBeenCalled()
  })
})
