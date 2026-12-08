// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { openDb } from '../../../src/main/store/db'
import { getRun } from '../../../src/main/store/runs'
import { RunSupervisor } from '../../../src/main/supervisor'
import { TerminalManager, type HostChannel } from '../../../src/main/terminal/manager'
import type { ToHost } from '../../../src/main/terminal/protocol'
import { SessionTerminals } from '../../../src/main/terminal/sessionTerminals'
import { TERMINAL_CANCELLED } from '../../../src/shared/terminal'
import type { SessionRef } from '../../../src/shared/thread'
import { msg } from '../helpers'

let root: string
let db: DatabaseSync
let claude: FakeAdapter
let sup: RunSupervisor
let posted: ToHost[]
let sessions: SessionTerminals

const SIZE = { cols: 80, rows: 24 }

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-session-terms-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  claude = new FakeAdapter('claude')
  sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), dot: new FakeAdapter('dot') }, () => {})
  posted = []
  // A host that records what it is asked; probes go unanswered, and nothing here waits on one.
  const host: HostChannel = { post: (m) => void (m.type === 'probe' || posted.push(m)), onMessage: () => {}, onExit: () => {}, kill: () => {} }
  const terminals = new TerminalManager(() => host, { changed: () => {}, data: () => {} }, async () => new Map(), async () => [])
  sessions = new SessionTerminals({ db, supervisor: sup, terminals })
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** An idle Claude run with a session, as its panel names it. */
async function idleRun(): Promise<SessionRef & { type: 'run' }> {
  const run = await sup.startRun('claude', msg('Work on it'), { folder: root })
  claude.emit(run.id, { type: 'turn.completed' })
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
