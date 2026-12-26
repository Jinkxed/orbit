// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { openDb } from '../../../src/main/store/db'
import { applyRecord } from '../../../src/main/outside/observe'
import type { ProviderHistory } from '../../../src/main/providers/types'
import { upsertExternalSession } from '../../../src/main/store/external'
import { getRun } from '../../../src/main/store/runs'
import { RunSupervisor } from '../../../src/main/supervisor'
import { TerminalManager, type HostChannel } from '../../../src/main/terminal/manager'
import type { ToHost } from '../../../src/main/terminal/protocol'
import { SessionTerminals } from '../../../src/main/terminal/sessionTerminals'
import { endsWithOrbitCount } from '../../../src/main/wiring'
import { runOfTerminalKey, TERMINAL_CANCELLED } from '../../../src/shared/terminal'
import type { SessionRef } from '../../../src/shared/thread'
import { msg } from '../helpers'

let root: string
let db: DatabaseSync
let claude: FakeAdapter
let codex: FakeAdapter
let gemini: FakeAdapter
let terminals: TerminalManager
/** The supervisor's options, read as it uses them: a test may shorten a wait. */
let supOpts: { terminalPromptWaitMs: number }
let sup: RunSupervisor
let posted: ToHost[]
let sessions: SessionTerminals

const SIZE = { cols: 80, rows: 24 }

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-session-terms-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  claude = new FakeAdapter('claude')
  codex = new FakeAdapter('codex')
  codex.terminalShares = true
  gemini = new FakeAdapter('gemini')
  supOpts = { terminalPromptWaitMs: 60_000 }
  sup = new RunSupervisor(db, { claude, codex, gemini, copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, {}, supOpts)
  posted = []
  // A host that records what it is asked; probes go unanswered, and nothing here waits on one.
  const host: HostChannel = { post: (m) => void (m.type === 'probe' || posted.push(m)), onMessage: () => {}, onExit: () => {}, kill: () => {} }
  // A prompt an agent's TUI takes reaches its run as app.ts wires it.
  const agentSubmit = (key: string) => {
    const runId = runOfTerminalKey(key)
    if (runId) sup.terminalSubmitted(runId)
  }
  terminals = new TerminalManager(() => host, { changed: () => {}, data: () => {}, agentSubmit }, async () => new Map(), async () => [])
  sessions = new SessionTerminals({ db, supervisor: sup, terminals })
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** An idle run with a session (Claude's by default), as its panel names it. */
async function idleRun(adapter: FakeAdapter = claude): Promise<SessionRef & { type: 'run' }> {
  const run = await sup.startRun(adapter.provider, msg('Work on it'), { folder: root })
  adapter.emit(run.id, { type: 'turn.completed' })
  await vi.waitFor(() => expect(getRun(db, run.id)?.status).toBe('idle'))
  return { type: 'run', id: run.id }
}

/** Holds each step aside until released or cancelled, as Claude's waits on a child finishing its turn; counts them. */
function holdStepAside() {
  const state = { steps: 0, release: () => {} }
  claude.beforeStepAside = (_id, signal) => {
    state.steps++
    return new Promise<void>((resolve, reject) => {
      state.release = resolve
      signal?.addEventListener('abort', () => reject(signal.reason))
    })
  }
  return state
}

const spawns = () => posted.filter((m) => m.type === 'spawn')

describe('SessionTerminals agent start', () => {
  it('attaches to the exact Codex daemon and refuses a lost thread without a local resume', async () => {
    const nativeRef = '019a0000-0000-7000-8000-0000000000bc'
    const { id } = upsertExternalSession(db, {
      provider: 'codex', nativeRef, folder: root, title: null, firstMessage: 'Hello', lastActivityAt: Date.now(), startedIn: 'terminal',
    })
    const ref = { type: 'outside' as const, id }
    const socket = vi.fn().mockResolvedValueOnce(null).mockResolvedValue('/tmp/verified.sock')
    const panel = new SessionTerminals({ db, supervisor: sup, terminals, codexTerminal: { socket, state: async () => 'readonly' } })
    await expect(panel.open(ref, 'attach', SIZE)).rejects.toThrow(/session changed/)
    expect(spawns()).toEqual([])
    await panel.open(ref, 'attach', SIZE)
    expect(socket).toHaveBeenCalledWith(nativeRef)
    const runRef = await idleRun(codex)
    await expect(panel.open(runRef, 'agent', SIZE)).rejects.toThrow(/session changed/)
    expect(spawns()[0]).toMatchObject({ args: ['resume', nativeRef, '--remote', 'unix:///tmp/verified.sock'], cwd: root })
    expect(codex.terminalsLaunched).toEqual([])
  })

  it('attaches directly to an outside job and never resumes it if the holder changes', async () => {
    const nativeRef = 'acdb1234-0000-4000-8000-000000000022'
    const { id } = upsertExternalSession(db, {
      provider: 'claude', nativeRef, folder: root, title: null, firstMessage: 'Hello', lastActivityAt: Date.now(), startedIn: 'terminal',
    })
    const ref = { type: 'outside' as const, id }
    const liveHolder = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(null).mockResolvedValue({ jobId: 'acdb1234', deliver: vi.fn() })
    const panel = new SessionTerminals({ db, supervisor: sup, terminals, liveHolder })
    vi.stubEnv('ORBIT_CLAUDE_BIN', process.execPath)
    try {
      await expect(panel.open(ref, 'attach', SIZE)).rejects.toThrow(/no longer sharing/)
      await expect(panel.open(ref, 'attach', SIZE)).rejects.toThrow(/could not check/)
      expect(spawns()).toEqual([])
      const opened = await panel.open(ref, 'attach', SIZE)
      expect(await panel.open(ref, 'attach', SIZE)).toEqual(opened)
      expect(liveHolder).toHaveBeenCalledWith(nativeRef, null)
      expect(spawns()).toHaveLength(1)
      expect(spawns()[0]).toMatchObject({ file: process.execPath, args: ['attach', 'acdb1234'], cwd: root })
      expect(claude.calls).toEqual([])
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('cancelled while it starts: rejects with TERMINAL_CANCELLED, spawns nothing, and the session stays Orbit’s', async () => {
    const ref = await idleRun()
    const held = holdStepAside()
    const opening = sessions.open(ref, 'agent', SIZE)
    await vi.waitFor(() => expect(held.steps).toBe(1))
    sessions.cancel(ref)
    await expect(opening).rejects.toThrow(TERMINAL_CANCELLED)
    expect(spawns()).toEqual([])
    expect(sup.terminalHolds(ref.id)).toBe(false)
    await sup.continueRun(ref.id, msg('still Orbit’s'))
    expect(claude.callsOf('send').map((c) => c.text)).toContain('still Orbit’s')
  })

  it('starts again after a cancel', async () => {
    const ref = await idleRun()
    const held = holdStepAside()
    const first = sessions.open(ref, 'agent', SIZE)
    await vi.waitFor(() => expect(held.steps).toBe(1))
    sessions.cancel(ref)
    await expect(first).rejects.toThrow(TERMINAL_CANCELLED)
    claude.beforeStepAside = undefined
    const t = await sessions.open(ref, 'agent', SIZE)
    expect(t).toMatchObject({ kind: 'agent', running: true })
    expect(spawns()).toHaveLength(1)
  })

  it('an open while the start is under way joins it: one step aside, one terminal', async () => {
    const ref = await idleRun()
    const held = holdStepAside()
    const first = sessions.open(ref, 'agent', SIZE)
    await vi.waitFor(() => expect(held.steps).toBe(1))
    const second = sessions.open(ref, 'agent', SIZE)
    held.release()
    const [a, b] = await Promise.all([first, second])
    expect(a.id).toBe(b.id)
    expect(held.steps).toBe(1)
    expect(spawns()).toHaveLength(1)
  })

  it('a cancel once it runs changes nothing', async () => {
    const ref = await idleRun()
    const t = await sessions.open(ref, 'agent', SIZE)
    sessions.cancel(ref)
    expect(sessions.list(ref).find((x) => x.id === t.id)).toMatchObject({ running: true })
    expect(sup.terminalHolds(ref.id)).toBe(true)
  })
})

describe('terminals at a quit', () => {
  /** What a quit would stop in the terminals, as the quit guard counts it. */
  const atQuit = () => endsWithOrbitCount({ turns: 0, terminals, supervisor: sup })

  /** The session's record as the TUI leaves it: its one turn in progress, or answered; written `at`, now by default. */
  const record = (open: boolean, at = new Date()): ProviderHistory => {
    const now = at.toISOString()
    return {
      turns: [{ userText: 'from the TUI', status: open ? 'in_progress' : 'completed', assistantFinal: open ? null : 'done', startedAt: now, endedAt: open ? null : now }],
      lastActivityAt: now,
      precision: 'ms',
    }
  }

  it('a Claude TUI holds a quit only while its record shows a turn in progress', async () => {
    const ref = await idleRun()
    await sessions.open(ref, 'agent', SIZE)
    // Idle at its prompt: quitting stops no work, the session stays as it is.
    expect(atQuit()).toBe(0)
    // The watcher reads a turn the TUI started: quitting now would stop it.
    applyRecord(db, ref.id, record(true))
    expect(getRun(db, ref.id)?.status).toBe('running')
    expect(atQuit()).toBe(1)
    applyRecord(db, ref.id, record(false))
    expect(atQuit()).toBe(0)
  })

  it('a turn that writes nothing for long still counts: the TUI holding the session is its live process', async () => {
    const ref = await idleRun()
    await sessions.open(ref, 'agent', SIZE)
    applyRecord(db, ref.id, record(true, new Date(Date.now() - 2 * 60 * 60_000)))
    expect(atQuit()).toBe(1)
  })

  /** Reads of the Claude session's record so far. */
  const reads = () => claude.callsOf('readHistory').length
  /** Waits (bounded, the reads back off) for `n` more reads than `from`, then for what they apply. */
  const readsPast = async (from: number, n = 1) => {
    await vi.waitFor(() => expect(reads()).toBeGreaterThanOrEqual(from + n), { timeout: 5_000 })
    await new Promise((r) => setImmediate(r))
  }

  /** Types `text`, then presses Enter, as xterm sends them. */
  const prompt = (id: string, text: string) => {
    terminals.input(id, text)
    terminals.input(id, '\r')
  }

  it('a prompt counts at once, and until its record shows its turn, however long that takes to be written', async () => {
    const ref = await idleRun()
    const t = await sessions.open(ref, 'agent', SIZE)
    const nativeRef = getRun(db, ref.id)!.nativeRef!
    // The record as it was before the prompt: its prompt hooks still run, nothing written yet.
    claude.history.set(nativeRef, record(false, new Date(Date.now() - 60_000)))
    const before = reads()
    prompt(t.id, 'run the build')
    expect(atQuit()).toBe(1)
    await readsPast(before, 2)
    expect(getRun(db, ref.id)?.status).toBe('idle')
    expect(atQuit()).toBe(1)
    // Claude writes the turn: the next read applies it, and the run counts for its status from then on.
    claude.history.set(nativeRef, record(true))
    await vi.waitFor(() => expect(getRun(db, ref.id)?.status).toBe('running'), { timeout: 5_000 })
    expect(atQuit()).toBe(1)
    applyRecord(db, ref.id, record(false))
    expect(atQuit()).toBe(0)
  })

  it('a line the turn before wrote after the Enter is no sign of the prompt: it still counts', async () => {
    const ref = await idleRun()
    const t = await sessions.open(ref, 'agent', SIZE)
    const nativeRef = getRun(db, ref.id)!.nativeRef!
    const before = reads()
    prompt(t.id, 'next thing')
    // The last turn began before the Enter; a late line of it moved the record's activity past the Enter.
    const earlier = record(false, new Date(Date.now() - 5_000))
    claude.history.set(nativeRef, { ...earlier, lastActivityAt: new Date(Date.now() + 1_000).toISOString() })
    await readsPast(before)
    expect(atQuit()).toBe(1)
  })

  it('a prompt whose turn the record shows, done already, stops counting once read', async () => {
    const ref = await idleRun()
    const t = await sessions.open(ref, 'agent', SIZE)
    const before = reads()
    prompt(t.id, 'quick one')
    expect(atQuit()).toBe(1)
    claude.history.set(getRun(db, ref.id)!.nativeRef!, record(false, new Date(Date.now() + 1)))
    await readsPast(before)
    expect(atQuit()).toBe(0)
  })

  it('an Enter that starts no turn (an empty line, /status) counts until the record has gone the prompt wait without one', async () => {
    supOpts.terminalPromptWaitMs = 600
    const ref = await idleRun()
    const t = await sessions.open(ref, 'agent', SIZE)
    claude.history.set(getRun(db, ref.id)!.nativeRef!, record(false, new Date(Date.now() - 60_000)))
    const before = reads()
    prompt(t.id, '/status')
    await readsPast(before)
    expect(atQuit()).toBe(1)
    await vi.waitFor(() => expect(atQuit()).toBe(0), { timeout: 5_000 })
  })

  it('keys that are no prompt (typing, arrows, Option+Enter, a paste) read nothing and never count', async () => {
    const ref = await idleRun()
    const t = await sessions.open(ref, 'agent', SIZE)
    const before = reads()
    terminals.input(t.id, 'half a promp\x1b[A')
    terminals.input(t.id, '\x1b\r')
    terminals.input(t.id, 'pasted\rlines')
    expect(atQuit()).toBe(0)
    await new Promise((r) => setTimeout(r, 400))
    expect(reads()).toBe(before)
  })

  it('a record that cannot be read keeps the prompt counted past the prompt wait, and is read again until it can be', async () => {
    supOpts.terminalPromptWaitMs = 0
    const ref = await idleRun()
    const t = await sessions.open(ref, 'agent', SIZE)
    claude.historyError = new Error('EACCES')
    const before = reads()
    prompt(t.id, 'go')
    await readsPast(before, 2)
    expect(atQuit()).toBe(1)
    claude.historyError = undefined
    claude.history.set(getRun(db, ref.id)!.nativeRef!, record(false, new Date(Date.now() + 1)))
    await vi.waitFor(() => expect(atQuit()).toBe(0), { timeout: 5_000 })
  })

  it('a Claude TUI that ended no longer counts, whatever its record last showed', async () => {
    const ref = await idleRun()
    await sessions.open(ref, 'agent', SIZE)
    applyRecord(db, ref.id, record(true))
    expect(atQuit()).toBe(1)
    await sup.releaseTerminal(ref.id)
    expect(atQuit()).toBe(0)
  })

  it('a Codex TUI never holds a quit: its turns run in Orbit’s app-server, which outlives the quit', async () => {
    const ref = await idleRun(codex)
    await sessions.open(ref, 'agent', SIZE)
    expect(atQuit()).toBe(0)
    terminals.input(sessions.list(ref)[0]!.id, '\r')
    expect(atQuit()).toBe(0)
    // A turn on the thread (the TUI's, or Orbit's) runs on past the quit.
    await sup.continueRun(ref.id, msg('a turn on the thread'))
    expect(getRun(db, ref.id)?.status).toBe('running')
    expect(atQuit()).toBe(0)
  })

  it('an agy TUI always holds a quit: Orbit cannot see its turns, which end with Orbit', async () => {
    const ref = await idleRun(gemini)
    await sessions.open(ref, 'agent', SIZE)
    expect(getRun(db, ref.id)?.status).toBe('idle')
    expect(atQuit()).toBe(1)
  })

  it("a session's shell has the artifact tools on, as its `!` commands do, whatever Orbit inherited", async () => {
    vi.stubEnv('CLAUDE_CODE_ARTIFACT', undefined)
    try {
      await sessions.open(await idleRun(), 'shell', SIZE)
      expect(spawns().at(-1)?.env['CLAUDE_CODE_ARTIFACT']).toBe('1')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('a shell still holds a quit while a job may run in it, beside an idle agent TUI', async () => {
    const ref = await idleRun()
    await sessions.open(ref, 'agent', SIZE)
    const shell = await sessions.open(ref, 'shell', SIZE)
    expect(atQuit()).toBe(0)
    terminals.input(shell.id, 'sleep 30\r')
    expect(atQuit()).toBe(1)
  })
})
