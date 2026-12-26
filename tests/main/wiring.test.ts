// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { everyAgent } from '../../src/shared/agents'
import type { SlashCommand } from '../../src/shared/commands'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: Handler) => handlers.set(channel, fn) },
  BrowserWindow: { getAllWindows: vi.fn(() => []), fromWebContents: vi.fn(() => null) },
  shell: { openExternal: vi.fn(), showItemInFolder: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
  nativeTheme: { themeSource: 'system' },
}))

const { createSessionDeps } = await import('../../src/main/sessionRuntime')
const { createManagedRuntime } = await import('../../src/main/agents/runtime')
const { sessionCompletion } = await import('../../src/main/sessionCompletion')
const { registerIpc } = await import('../../src/main/ipc')
const { dbPath, orbitHome } = await import('../../src/main/paths')
const { openDb } = await import('../../src/main/store/db')
const { RunSupervisor } = await import('../../src/main/supervisor')
const { FakeAdapter } = await import('../../src/main/providers/fake')
const { WriterHeldError } = await import('../../src/main/providers/types')
const { commandCatalog, endsWithOrbitCount } = await import('../../src/main/wiring')
const { typed } = await import('./helpers')
const { rendererFixture } = await import('./trustedRendererFixture')

let root: string
let db: DatabaseSync
let renderer: ReturnType<typeof rendererFixture>

beforeEach(() => {
  handlers.clear()
  renderer = rendererFixture()
  root = mkdtempSync(join(tmpdir(), 'orbit-wiring-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  renderer.destroy()
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** The launch's composition, as app.ts makes it: the catalog asks the supervisor, and IPC serves the catalog. */
function compose() {
  const claude = new FakeAdapter('claude')
  const codex = new FakeAdapter('codex')
  const adapters = { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }
  codex.folderCommands = async () => [{ name: 'compact', description: 'Compact' }]
  codex.commands = async () => [{ name: 'compact', description: 'Compact' }]
  const supervisor = new RunSupervisor(db, adapters, () => {})
  const commands = commandCatalog(db, adapters, () => supervisor)
  const jobs = { housekeeper: () => null, limited: <T>(fn: () => Promise<T>) => fn() }
  const broadcast = () => {}
  const sessions = createSessionDeps(db, supervisor, { ready: Promise.resolve(), broadcast })
  const managed = createManagedRuntime(sessions, {
    orbitHome, jobs, broadcast, quitting: () => false, providersDetected: () => false,
    requestsChanged: () => {}, onResume: () => () => {},
  })
  registerIpc(db, supervisor, jobs, {
    agents: { detect: async () => ({ detected: everyAgent('unknown'), preferred: null, onboarded: true }) },
    commands, sessions, managed, completion: sessionCompletion(db, broadcast),
  })
  const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(renderer.event, ...args))
  return { claude, codex, supervisor, call }
}

describe('the launch composition (D2)', () => {
  it("serves the / menu through the catalog, which hears the supervisor's Codex app hold", async () => {
    const { codex, supervisor, call } = compose()
    const run = await supervisor.startRun('codex', { text: 'Work', images: [] }, { folder: root })
    codex.emit(run.id, { type: 'turn.completed' })
    expect(await call('orbit:commands:list', { runId: run.id })).toMatchObject({ heldElsewhere: false, commands: [{ name: 'compact' }] })
    codex.sendError = new WriterHeldError('thread already has an active writer')
    await expect(supervisor.continueRun(run.id, { text: 'more', images: [] })).rejects.toBeInstanceOf(WriterHeldError)
    expect(await call('orbit:commands:list', { runId: run.id })).toEqual({ commands: [], heldElsewhere: true })
  })

  it('the quit guard counts the messages waiting behind a command', async () => {
    const { supervisor } = compose()
    const listed: SlashCommand[] = [{ name: 'compact', description: 'Compact', source: 'builtin' }]
    const run = await supervisor.startRun('claude', { text: 'Work', images: [] }, { folder: root })
    expect(endsWithOrbitCount({ turns: 1, supervisor })).toBe(1)
    await supervisor.continueRun(run.id, typed('/compact', listed))
    await supervisor.continueRun(run.id, { text: 'and then this', images: [] })
    expect(endsWithOrbitCount({ turns: 1, forYou: { activeCount: () => 2 }, shells: { activeCount: () => 3 }, supervisor })).toBe(1 + 2 + 3 + 2)
    expect(endsWithOrbitCount({ turns: 0 })).toBe(0)
  })
})
