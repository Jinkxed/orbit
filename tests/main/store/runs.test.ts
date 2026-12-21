// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { openDb, transaction } from '../../../src/main/store/db'
import {
  appendEvent, createRun, getRun, listBoardRuns, listEventsForRun, openPending, setRunExtraFolders, setRunStatus,
  runClockCounts, storedItemIds, touch, TOUCH_EVERY_MS,
} from '../../../src/main/store/runs'
import { RUN_FOLDERS_DAMAGED } from '../../../src/shared/extraFolders'
import type { RunStatus } from '../../../src/shared/types'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-runs-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const newRun = () =>
  createRun(db, {
    instruction: 'Do it', provider: 'claude', model: 'claude-opus-5-5', effort: null,
    permissionProfile: 'auto', folder: '/tmp',
  }).id
const open = (runId: string, id = 'r1') => openPending(db, runId, { providerRequestId: id, kind: 'approval', prompt: {} })
/** Every stored request's state, open or not, in the order they were opened. */
const states = () => (db.prepare('SELECT state FROM pending_requests ORDER BY rowid').all() as { state: string }[]).map((p) => p.state)

it.each([
  [{ connector: { tool: 'Update demo ticket' } }, false],
  [{ method: 'item/commandExecution/requestApproval', params: { command: 'ls', availableDecisions: ['cancel'] } }, false],
  [{ method: 'item/commandExecution/requestApproval', params: { command: 'ls', availableDecisions: ['accept', 'cancel'] } }, true],
] as const)('keeps Codex approvals in Needs you and offers a quick action only when appropriate', (prompt, quick) => {
  const run = createRun(db, {
    instruction: 'Do it', provider: 'codex', model: 'gpt-6.1-terra', effort: null,
    permissionProfile: 'auto', folder: '/tmp',
  })
  setRunStatus(db, run.id, 'running')
  openPending(db, run.id, { providerRequestId: 'r1', kind: 'approval', prompt })
  const [board] = listBoardRuns(db)
  expect(board?.waitingReason).toBe('approval')
  expect(!!board?.approvalId).toBe(quick)
})

it('replaces a redelivered grant token without leaving the stale card answerable', () => {
  const id = newRun()
  const deliver = (generation: string) => openPending(db, id, {
    providerRequestId: 'r1', kind: 'approval', prompt: { always: { scope: 'Demo', generation } },
  })
  const first = deliver('first')
  const next = deliver('second')
  expect(next.id).not.toBe(first.id)
  expect(next).toMatchObject({ state: 'open', prompt: { always: { generation: 'second' } } })
  expect(states()).toEqual(['open'])
})

describe('setRunStatus transition guard', () => {
  for (const terminal of ['failed', 'completed', 'interrupted'] as RunStatus[]) {
    it(`a ${terminal} run never moves without allowTerminal`, () => {
      const id = newRun()
      expect(setRunStatus(db, id, terminal, { error: 'first' })).toBe(true)
      for (const next of ['running', 'idle', 'failed', 'interrupted', 'completed'] as RunStatus[]) {
        expect(setRunStatus(db, id, next, { error: 'late' })).toBe(false)
      }
      expect(getRun(db, id)).toMatchObject({ status: terminal, error: 'first' })
    })
  }

  it('allowTerminal reopens an ended run', () => {
    const id = newRun()
    setRunStatus(db, id, 'failed', { error: 'boom' })
    expect(setRunStatus(db, id, 'running', { error: null, allowTerminal: true })).toBe(true)
    expect(getRun(db, id)).toMatchObject({ status: 'running', error: null })
  })

  it('ending a run expires open requests in the same call; staying active keeps them', () => {
    const id = newRun()
    open(id)
    setRunStatus(db, id, 'running')
    expect(states()).toEqual(['open'])
    setRunStatus(db, id, 'interrupted')
    expect(states()).toEqual(['expired'])
  })

  it('going idle keeps open requests open: only an ended run expires them', () => {
    const id = newRun()
    setRunStatus(db, id, 'running')
    open(id)
    expect(setRunStatus(db, id, 'idle')).toBe(true)
    expect(states()).toEqual(['open'])
    setRunStatus(db, id, 'completed')
    expect(states()).toEqual(['expired'])
  })

  it('a refused move expires nothing', () => {
    const id = newRun()
    setRunStatus(db, id, 'failed')
    open(id, 'late')
    expect(setRunStatus(db, id, 'interrupted')).toBe(false)
    expect(states()).toEqual(['open'])
  })
})

describe('event sequence and last_event_at', () => {
  afterEach(() => vi.useRealTimers())

  it('throttles an idle heartbeat without retaining a clock and reseeds on continuation', () => {
    vi.useFakeTimers({ now: 1_000_000 })
    const id = newRun()
    appendEvent(db, id, { type: 'turn.completed' })
    setRunStatus(db, id, 'idle')
    expect(touch(db, id)).toBe(false)
    vi.advanceTimersByTime(TOUCH_EVERY_MS)
    expect(touch(db, id)).toBe(true)
    expect(touch(db, id)).toBe(false)
    expect(runClockCounts(db)).toEqual({ nextSeq: 0, touchedAt: 0 })
    setRunStatus(db, id, 'running')
    expect(appendEvent(db, id, { type: 'turn.started' })).toBe(2)
  })

  it('releases both clocks on completion, including after late events, and resumes from storage', () => {
    const id = newRun()
    appendEvent(db, id, { type: 'turn.started' })
    expect(runClockCounts(db)).toEqual({ nextSeq: 1, touchedAt: 1 })
    setRunStatus(db, id, 'completed')
    transaction(db, () => {
      for (let n = 0; n < 2000; n++) {
        const other = newRun()
        appendEvent(db, other, { type: 'turn.completed' })
        setRunStatus(db, other, 'completed')
      }
    })
    expect(runClockCounts(db)).toEqual({ nextSeq: 0, touchedAt: 0 })
    expect(appendEvent(db, id, { type: 'turn.completed' })).toBe(2)
    touch(db, id)
    expect(runClockCounts(db)).toEqual({ nextSeq: 0, touchedAt: 0 })
    setRunStatus(db, id, 'running', { allowTerminal: true })
    expect(appendEvent(db, id, { type: 'turn.started' })).toBe(3)
  })

  it('numbers events per run from 1, and a reopened database continues from the stored maximum', () => {
    const a = newRun()
    const b = newRun()
    expect(appendEvent(db, a, { type: 'turn.started' })).toBe(1)
    expect(appendEvent(db, a, { type: 'turn.completed' })).toBe(2)
    expect(appendEvent(db, b, { type: 'turn.started' })).toBe(1)
    db.close()
    db = openDb(dbPath())
    expect(appendEvent(db, a, { type: 'turn.started' })).toBe(3)
    expect((db.prepare('SELECT seq FROM events WHERE run_id = ? ORDER BY seq').all(a) as { seq: number }[]).map((e) => e.seq)).toEqual([1, 2, 3])
  })

  it('listEventsForRun reads a sequence window, optionally of one type', () => {
    const id = newRun()
    appendEvent(db, id, { type: 'message', role: 'user', text: 'go', final: true })
    appendEvent(db, id, { type: 'tool.started', name: 'Write', summary: 'a.md', paths: ['a.md'] })
    appendEvent(db, id, { type: 'message', role: 'assistant', text: 'done', final: true })
    appendEvent(db, id, { type: 'turn.completed' })
    expect(listEventsForRun(db, id).map((e) => e.type)).toEqual(['message', 'tool.started', 'message', 'turn.completed'])
    expect(listEventsForRun(db, id, { uptoSeq: 3, type: 'message' }).map((e) => e.type === 'message' && e.text)).toEqual(['go', 'done'])
    expect(listEventsForRun(db, id, { afterSeq: 1, type: 'message' })).toHaveLength(1)
    expect(listEventsForRun(db, id, { afterSeq: 3, type: 'message' })).toEqual([])
  })

  it('an event sets last_event_at; a heartbeat within TOUCH_EVERY_MS of the last write skips the database', () => {
    vi.useFakeTimers({ now: 1_000_000 })
    const id = newRun()
    const lastEventAt = () => getRun(db, id)!.lastEventAt
    vi.setSystemTime(2_000_000)
    appendEvent(db, id, { type: 'turn.started' })
    expect(lastEventAt()).toBe(new Date(2_000_000).toISOString())
    vi.setSystemTime(2_000_000 + TOUCH_EVERY_MS - 1)
    touch(db, id)
    expect(lastEventAt()).toBe(new Date(2_000_000).toISOString())
    vi.setSystemTime(2_000_000 + TOUCH_EVERY_MS)
    touch(db, id)
    expect(lastEventAt()).toBe(new Date(2_000_000 + TOUCH_EVERY_MS).toISOString())
  })
})

describe('storedItemIds', () => {
  const tool = (itemId: string) => ({ type: 'tool.started' as const, name: 'command', summary: 'ls', itemId })
  const said = (itemId: string) => ({ type: 'message' as const, role: 'assistant' as const, text: 'ok', final: true, itemId })
  /** In id order: the set is what counts, not the order SQLite returns it in. */
  const ids = (runId: string) => storedItemIds(db, runId).sort()

  it('reads the item ids from the turn of the last stored item on, each once, and none for a run without any', () => {
    const run = newRun()
    expect(ids(run)).toEqual([])
    appendEvent(db, run, { type: 'message', role: 'user', text: 'go', final: true })
    expect(ids(run)).toEqual([])
    for (const e of [{ type: 'turn.started' as const }, tool('exec-0'), said('msg-0'), { type: 'turn.completed' as const }]) appendEvent(db, run, e)
    expect(ids(run)).toEqual(['exec-0', 'msg-0'])
    for (const e of [{ type: 'turn.started' as const }, tool('exec-1'), tool('exec-1'), said('msg-1')]) appendEvent(db, run, e)
    expect(ids(run)).toEqual(['exec-1', 'msg-1'])
  })

  it('a turn.started after the last stored item does not narrow it: that turn has shown nothing yet', () => {
    const run = newRun()
    for (const e of [{ type: 'turn.started' as const }, tool('exec-0'), said('msg-0'), { type: 'turn.completed' as const }, { type: 'turn.started' as const }]) {
      appendEvent(db, run, e)
    }
    expect(ids(run)).toEqual(['exec-0', 'msg-0'])
  })

  it('reads the turn ids of the turn.started events in the same window, and none from turn starts without one', () => {
    const run = newRun()
    for (const e of [{ type: 'turn.started' as const, turnId: 'turn-0' }, tool('exec-0'), { type: 'turn.completed' as const }]) appendEvent(db, run, e)
    for (const e of [{ type: 'turn.started' as const, turnId: 'turn-1' }, tool('exec-1'), said('msg-1')]) appendEvent(db, run, e)
    expect(ids(run)).toEqual(['exec-1', 'msg-1', 'turn-1'])
    // A later turn that has shown nothing yet still names itself.
    appendEvent(db, run, { type: 'turn.completed' })
    appendEvent(db, run, { type: 'turn.started', turnId: 'turn-2' })
    expect(ids(run)).toEqual(['exec-1', 'msg-1', 'turn-1', 'turn-2'])
    const plain = newRun()
    for (const e of [{ type: 'turn.started' as const }, tool('exec-9')]) appendEvent(db, plain, e)
    expect(ids(plain)).toEqual(['exec-9'])
  })

  it('items stored with no turn.started before them are all read', () => {
    const run = newRun()
    appendEvent(db, run, tool('exec-0'))
    appendEvent(db, run, said('msg-0'))
    expect(ids(run)).toEqual(['exec-0', 'msg-0'])
  })
})

describe('extra folders', () => {
  const make = (extraFolders?: string[]) =>
    createRun(db, {
      instruction: 'Do it', provider: 'claude', model: 'claude-opus-5-5', effort: null,
      permissionProfile: 'auto', folder: '/tmp', ...(extraFolders ? { extraFolders } : {}),
    })
  const column = (id: string): string | null =>
    (db.prepare('SELECT extra_folders FROM runs WHERE id = ?').get(id) as { extra_folders: string | null }).extra_folders

  it('stores the list a run starts with, replaces it, and clears it', () => {
    const run = make(['/a', '/b'])
    expect(run.extraFolders).toEqual(['/a', '/b'])
    expect(getRun(db, run.id)!.extraFolders).toEqual(['/a', '/b'])
    setRunExtraFolders(db, run.id, ['/c'])
    expect(getRun(db, run.id)!.extraFolders).toEqual(['/c'])
    setRunExtraFolders(db, run.id, [])
    expect(getRun(db, run.id)!.extraFolders).toEqual([])
    expect(column(run.id)).toBe('[]')
  })

  it('tells a run whose list Orbit decided, even as none, from one that never named any', () => {
    // A run Orbit starts decided its folders from the start, even with none.
    const started = make()
    expect(column(started.id)).toBe('[]')
    expect(started).toMatchObject({ extraFolders: [], extraFoldersSet: true })
    expect(make(['/a']).extraFoldersSet).toBe(true)
    // One taken over from outside named none until Chad sets them; so did a run stored before extra folders, as none.
    const none = createRun(db, { instruction: 'Outside', provider: 'claude', model: 'claude-opus-5-5', effort: null, permissionProfile: 'auto', folder: '/tmp', origin: 'external' })
    expect(column(none.id)).toBeNull()
    expect(none.extraFoldersSet).toBe(false)
    expect(getRun(db, none.id)!.extraFoldersSet).toBe(false)
    db.prepare('UPDATE runs SET extra_folders = NULL WHERE id = ?').run(started.id)
    expect(getRun(db, started.id)).toMatchObject({ extraFolders: [], extraFoldersSet: true })
    setRunExtraFolders(db, none.id, ['/a'])
    expect(getRun(db, none.id)).toMatchObject({ extraFolders: ['/a'], extraFoldersSet: true })
    setRunExtraFolders(db, none.id, [])
    expect(getRun(db, none.id)).toMatchObject({ extraFolders: [], extraFoldersSet: true })
  })

  it('a damaged column reads as an error on the run, never as no folders it would name, and a new list repairs it', () => {
    const run = make(['/a'])
    for (const bad of ['{nope', '"docs"', '[1]', '{"0":"/a"}']) {
      db.prepare('UPDATE runs SET extra_folders = ? WHERE id = ?').run(bad, run.id)
      // Not named to the provider (extraFoldersSet false), so a list read short takes nothing away.
      expect(getRun(db, run.id)).toMatchObject({ extraFolders: [], extraFoldersSet: false, extraFoldersError: RUN_FOLDERS_DAMAGED })
      expect(listBoardRuns(db).map((b) => b.run.id)).toContain(run.id)
    }
    setRunExtraFolders(db, run.id, ['/b'])
    expect(getRun(db, run.id)).toMatchObject({ extraFolders: ['/b'], extraFoldersSet: true })
    expect(getRun(db, run.id)).not.toHaveProperty('extraFoldersError')
  })

  it('refuses an unknown run', () => {
    expect(() => setRunExtraFolders(db, 'nope', ['/a'])).toThrow('Unknown run nope')
  })

  it('reads [] from a run made without any', () => {
    expect(make().extraFolders).toEqual([])
  })
})

