// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StatementSync, type DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { boardRows } from '../../src/main/outside/file'
import { SessionWatcher } from '../../src/main/outside/watcher'
import { FakeAdapter } from '../../src/main/providers/fake'
import { boardReader, rowChanges } from '../../src/main/rowChanges'
import { openDb } from '../../src/main/store/db'
import { upsertExternalSession } from '../../src/main/store/external'
import { setWorkFolder } from '../../src/main/store/workFolders'
import { RunSupervisor } from '../../src/main/supervisor'
import { throttleChanges } from '../../src/main/throttle'
import type { ChangeEvent } from '../../src/shared/types'
import { boardRun, outsideSession } from './outside/builders'
import { fakeSource } from './outside/fakeSources'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-changes-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(join(root, 'test.db'))
})
afterEach(() => {
  vi.useRealTimers()
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

function populate(count: number) {
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
    INSERT INTO runs (id, instruction, provider, native_ref, status, started_at, last_event_at)
    SELECT 'other-' || i, 'Example', 'codex', 'ref-' || i, 'idle', i, i FROM n;
    INSERT INTO todos (id, text, origin, source_provider, source_ref, created_by, created_at, kind)
    SELECT id, 'Sample', 'session', provider, native_ref, 'for_you', started_at, 'check' FROM runs WHERE provider = 'codex';
    INSERT INTO shift_items (id, task, folder, source_run_id, position)
    SELECT id, 'Sample', '/sample', id, started_at FROM runs WHERE provider = 'codex'`)
}

it.each(['usage', 'subagent'])('one %s update reads a fixed number of statements and rows with a small and large board', async (what) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const path = join(root, 'record.jsonl')
  const sources = [fakeSource('claude', { recordPath: async () => path })]
  const list = (only?: 'runs' | 'outside', ids?: string[]) => boardRows(db, sources, { only, runIds: ids, outsideIds: ids })
  const board = boardReader(list)
  const events: ChangeEvent[] = []
  const send = (e: ChangeEvent) => {
    events.push(e)
    board.changed(e)
    if (e.kind === 'sessions') list('runs', e.runIds)
    if (e.kind === 'outside') list('outside', e.outsideIds)
  }
  const { change } = throttleChanges(runIds => send({ kind: 'sessions', runIds }), 75)
  const claude = new FakeAdapter('claude')
  const supervisor = new RunSupervisor(db, {
    claude, codex: new FakeAdapter('codex'), dot: new FakeAdapter('dot'), gemini: new FakeAdapter('gemini'),
  }, (id, relink) => change(relink ? undefined : id))
  const watcher = new SessionWatcher(db, {
    sources, housekeeper: () => null, onChange: vi.fn(), onRowDataChange: rowChanges(db, send, change, 5000).scanned,
  })
  const run = await supervisor.startRun('claude', { text: 'Example', images: [] }, { folder: root })
  claude.emit(run.id, { type: 'turn.completed' })
  vi.advanceTimersByTime(75)
  const measure = async (n: number) => {
    board.read(true)
    events.length = 0
    const get = vi.spyOn(StatementSync.prototype, 'get')
    const all = vi.spyOn(StatementSync.prototype, 'all')
    try {
      if (what === 'usage') {
        writeFileSync(path, JSON.stringify({ type: 'assistant', message: { id: `example-${n}`, model: 'claude-sonnet-4-5', content: [],
          usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: n } } }) + '\n', { flag: 'a' })
        await watcher.readUsage([{ provider: 'claude', nativeRef: run.nativeRef! }])
      } else {
        claude.emit(run.id, { type: 'files.written', paths: ['/sample/notes.md'] })
      }
      vi.advanceTimersByTime(5075)
      expect(events).toEqual([{ kind: 'sessions', runIds: [run.id] }])
      const rows = board.read()
      expect(board.read()).toBe(rows)
      return { queries: get.mock.calls.length + all.mock.calls.length,
        rows: get.mock.calls.length + all.mock.results.reduce((sum, r) => sum + r.value.length, 0) }
    } finally {
      get.mockRestore()
      all.mockRestore()
    }
  }
  // Warm the usage reader and its one-time migrations.
  await measure(1)
  const small = await measure(2)
  populate(1000)
  const large = await measure(3)
  expect(large).toEqual(small)
  expect(large.rows).toBeLessThan(60)
  watcher.dispose()
})

it('includes every row in a changed worktree and all refs folded into a cost window', () => {
  vi.useFakeTimers()
  const started = boardRun(db, { folder: '/sample/start' })
  const moved = outsideSession({ folder: '/sample/start' })
  const { id } = upsertExternalSession(db, moved)
  setWorkFolder(db, moved.nativeRef, moved.folder!, '/sample/work')
  const send = vi.fn()
  const run = vi.fn()
  const changes = rowChanges(db, send, run, 5000)
  changes.send([], new Set(['/sample/work']))
  expect(send).toHaveBeenCalledExactlyOnceWith({ kind: 'outside', outsideIds: [id] })
  expect(run).not.toHaveBeenCalled()
  changes.send([], new Set(['/sample/start']))
  expect(run).toHaveBeenCalledExactlyOnceWith(started.id)
  expect(send).toHaveBeenCalledTimes(1)
  send.mockClear()
  const other = outsideSession()
  const next = upsertExternalSession(db, other)
  for (const session of [moved, other, moved]) changes.scanned({ tickets: false }, [session])
  vi.advanceTimersByTime(5000)
  expect(send).toHaveBeenCalledExactlyOnceWith({ kind: 'outside', outsideIds: [id, next.id] })
})
