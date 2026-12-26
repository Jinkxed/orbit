// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbPath } from '../../src/main/paths'
import { FakeAdapter } from '../../src/main/providers/fake'
import { STOP_UNDER_WAY } from '../../src/main/providers/types'
import { openDb } from '../../src/main/store/db'
import { listEventsForRun } from '../../src/main/store/runs'
import { QUITTING, RunSupervisor } from '../../src/main/supervisor'
import { waitUntil } from '../processes'
import { msg } from './helpers'

/**
 * The folder checks continueRun makes, held while `held` is set: each waits on its own gate, in call order, opened by
 * the test, so a check can be made to end before or after another, or after a Stop. A held check passes the run's
 * folders as they are (startRun validated them), so nothing but the gates decides when it ends.
 */
const checks = vi.hoisted(() => ({ held: false, gates: [] as { open: () => void }[] }))
vi.mock('../../src/main/extraFolders', async (original) => {
  const real = await original<typeof import('../../src/main/extraFolders')>()
  return {
    ...real,
    validateExtraFolders: async (...args: Parameters<typeof real.validateExtraFolders>) => {
      if (!checks.held) return real.validateExtraFolders(...args)
      await new Promise<void>((open) => checks.gates.push({ open }))
      return args[1] as string[]
    },
  }
})

let root: string
let db: DatabaseSync
let claude: FakeAdapter
let sup: RunSupervisor

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-test-'))
  // The data root sits beside the projects, as in a real install: a folder inside it is Orbit's own.
  process.env['ORBIT_HOME'] = join(root, 'orbit-data')
  db = openDb(dbPath())
  claude = new FakeAdapter('claude')
  sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
})

afterEach(() => {
  checks.held = false
  checks.gates = []
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** A run with one extra folder, its first turn ended unless `running`; checks held from now on. */
const runWithExtraFolder = async (running = false) => {
  const folder = join(root, 'work')
  const docs = join(root, 'docs')
  mkdirSync(folder)
  mkdirSync(docs)
  const run = await sup.startRun('claude', msg('Go'), { folder, extraFolders: [realpathSync(docs)] })
  if (!running) claude.emit(run.id, { type: 'turn.completed' })
  checks.held = true
  return run
}

/** Resolves once `n` folder checks are held. */
const held = (n: number): Promise<void> =>
  waitUntil(() => {
    if (checks.gates.length < n) throw new Error(`${checks.gates.length} of ${n} folder checks held`)
  })

describe("startRun's extra folder check", () => {
  it('a quit begun while the folders are read refuses the start, writing nothing', async () => {
    const folder = join(root, 'work')
    const docs = join(root, 'docs')
    mkdirSync(folder)
    mkdirSync(docs)
    checks.held = true
    const start = sup.startRun('claude', msg('Go'), { folder, extraFolders: [realpathSync(docs)] })
    await held(1)
    sup.closeForQuit()
    checks.gates[0]!.open()
    await expect(start).rejects.toThrow(QUITTING)
    expect(db.prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 0 })
    expect(claude.callsOf('start')).toHaveLength(0)
  })
})

describe('continueRun\'s extra folder check', () => {
  it('keeps back-to-back sends in the order typed, however their checks end', async () => {
    const run = await runWithExtraFolder()
    const first = sup.continueRun(run.id, msg('first'))
    const second = sup.continueRun(run.id, msg('second'))
    await held(1)
    // Both sends are on their way (each reached its check's queue at once): the second's check has not started while
    // the first's is held, so it cannot end first.
    expect(checks.gates).toHaveLength(1)
    checks.gates[0]!.open()
    await held(2)
    checks.gates[1]!.open()
    await Promise.all([first, second])
    expect(claude.callsOf('send').map((c) => c.text)).toEqual(['first', 'second'])
  })

  it('a Stop that begins and ends while the check runs refuses the message: nothing is recorded or sent', async () => {
    const run = await runWithExtraFolder(true)
    const reply = sup.continueRun(run.id, msg('after stop'))
    await held(1)
    await sup.interrupt(run.id)
    const recorded = listEventsForRun(db, run.id).length
    checks.gates[0]!.open()
    await expect(reply).rejects.toThrow(STOP_UNDER_WAY)
    expect(claude.callsOf('send')).toHaveLength(0)
    expect(listEventsForRun(db, run.id).length).toBe(recorded)
  })

  it('decides to queue or send from the run as it is once the check ends: a command sent mid-turn goes once the turn ended meanwhile', async () => {
    const run = await runWithExtraFolder(true)
    const compact = sup.continueRun(run.id, { ...msg(''), command: { name: 'compact', source: 'claude' } } as never)
    await held(1)
    claude.emit(run.id, { type: 'turn.completed' })
    checks.gates[0]!.open()
    await compact
    expect(claude.callsOf('send').map((c) => c.command?.name)).toEqual(['compact'])
    expect(sup.heldFor(run.id)).toEqual([])
  })
})
