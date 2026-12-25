// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { retryUserMessages } from '../../../src/main/store/retryHistory'
import { dbPath } from '../../../src/main/paths'
import { openDb, transaction } from '../../../src/main/store/db'
import {
  appendEvent, createRun, getRun, lastMessageSeq, lastUserTurn, listBoardRuns, listEventsForRun, openDeliveryMessage, openPending, recentUserMessages, setRunExtraFolders, setRunStatus,
  runClockCounts, storedItemIds, touch, TOUCH_EVERY_MS,
} from '../../../src/main/store/runs'
import { openDeliveryIndex } from '../../../src/shared/runs'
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

it('retains each saved retry across later prompts and reopen, resolving only the named message', () => {
  const id = newRun()
  const save = (text: string) => {
    const messageSeq = appendEvent(db, id, { type: 'message', role: 'user', text, final: true })
    appendEvent(db, id, { type: 'delivery.uncertain', savedForRetry: true, messageSeq, text })
    return messageSeq
  }
  const first = save('first')
  const second = save('second')
  appendEvent(db, id, { type: 'message', role: 'user', text: 'independent', final: true })
  db.close()
  db = openDb(dbPath())
  for (const [savedMessageSeq, text] of [[second, 'second'], [first, 'first']] as const) {
    const saved = openDeliveryMessage(db, id)!
    expect(saved.message?.text).toBe(text)
    expect(openDeliveryIndex(listEventsForRun(db, id))).toBe(saved.seq - 1)
    appendEvent(db, id, { type: 'delivery.resolved', savedMessageSeq })
  }
  expect(openDeliveryMessage(db, id)).toBeNull()
  expect(openDeliveryIndex(listEventsForRun(db, id))).toBe(-1)
})

it.each([20, 20_000])('seeks sparse user events past %i assistant messages, including after migration', (count) => {
  const id = newRun()
  const empty = newRun()
  db.exec('DROP INDEX idx_events_user')
  const insert = db.prepare("INSERT INTO events(run_id, seq, type, payload, at) VALUES (?, ?, 'message', ?, ?)")
  const message = { type: 'message', role: 'user', text: 'Original prompt', final: true }
  transaction(db, () => {
    insert.run(id, 1, JSON.stringify(message), 100)
    insert.run(id, 2, JSON.stringify({ ...message, text: 'With a file', images: [{ path: 'notes.txt', name: 'notes.txt', mediaType: 'text/plain' }] }), 200)
    insert.run(id, 3, JSON.stringify({ ...message, text: 'Historical', historical: true }), 300)
    const reply = JSON.stringify({ ...message, role: 'assistant', text: 'Reply '.repeat(85) })
    for (let seq = 4; seq < count + 4; seq++) insert.run(id, seq, reply, 400)
  })
  db.close()
  db = openDb(dbPath())
  const prepare = vi.spyOn(db, 'prepare')
  expect(recentUserMessages(db, id)).toEqual([
    { text: 'Historical', at: 300 },
    { text: 'With a file', files: ['notes.txt'], at: 200 },
    { text: 'Original prompt', at: 100 },
  ])
  expect(openDeliveryMessage(db, id)).toBeNull()
  const [boundary] = prepare.mock.calls.find(([sql]) => sql.includes('FROM saved_replies'))!
  const searches = db.prepare('EXPLAIN QUERY PLAN ' + boundary).all(id).map(row => String(row.detail))
  expect(searches.filter(step => step.includes('SEARCH events USING COVERING INDEX idx_events_run_type'))).toHaveLength(2)
  expect(searches).toContainEqual(expect.stringContaining('SEARCH events USING INDEX idx_events_user'))
  expect(searches.some(step => step.includes('SCAN events'))).toBe(false)
  const [query] = prepare.mock.calls.find(([sql]) => sql.includes('AS images'))!
  expect(retryUserMessages(db, id).map(event => event.text)).toEqual(['Original prompt', 'With a file', 'Historical'])
  const [retry] = prepare.mock.calls.find(([sql]) => sql.includes('automaticCorrection'))!
  expect(db.prepare('EXPLAIN QUERY PLAN ' + retry).all(id).filter(row => String(row.detail).includes('SEARCH events USING INDEX idx_events_user'))).toHaveLength(2)
  prepare.mockRestore()
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + query).all(id, 20).map(row => row.detail)
  expect(plan).toEqual([expect.stringMatching(/SEARCH events USING INDEX idx_events_user \(run_id=\?\)/)])
  // Only the two fields returned from each candidate are decoded. Role is established by the index.
  expect(db.prepare('EXPLAIN ' + query).all(id, 20).filter(row => String(row.p4).includes('json_extract'))).toHaveLength(2)
  expect(db.prepare("SELECT seq FROM events INDEXED BY idx_events_user WHERE run_id = ? AND type = 'message' AND json_extract(payload, '$.role') = 'user'").all(id))
    .toEqual([{ seq: 1 }, { seq: 2 }, { seq: 3 }])
  expect(recentUserMessages(db, id, 1)).toEqual([{ text: 'Historical', at: 300 }])
  expect(lastMessageSeq(db, id)).toBe(2)
  expect(lastUserTurn(db, id)).toMatchObject({ lastUserSeq: 3, hasLaterEvent: true, isFirst: false })
  expect(recentUserMessages(db, empty)).toEqual([])
  expect(lastUserTurn(db, empty).lastUserSeq).toBeNull()
})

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

