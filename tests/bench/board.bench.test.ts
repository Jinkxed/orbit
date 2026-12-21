// What a change costs on a large board, printed as a table. It asserts no time: the suite's tests count reads,
// renders and process starts, which hold under any machine load.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { boardProjection } from '../../src/main/boardProjection'
import { boardRows } from '../../src/main/outside/file'
import { openDb } from '../../src/main/store/db'

const RUNS = Number(process.env['ORBIT_BENCH_RUNS'] ?? 20_000)
const WARMUPS = 2
const SAMPLES = 7

let root: string
let db: DatabaseSync

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-bench-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(join(root, 'bench.db'))
  // One run in ten is unfinished and one in a thousand is working, the shape of a long-used board.
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < ${RUNS})
    INSERT INTO runs (id, instruction, provider, native_ref, status, folder, started_at, last_event_at, done_at)
    SELECT 'run-' || i, 'Example', CASE i % 3 WHEN 0 THEN 'codex' WHEN 1 THEN 'claude' ELSE 'gemini' END, 'ref-' || i,
      CASE WHEN i % 1000 = 0 THEN 'running' WHEN i % 10 = 0 THEN 'idle' ELSE 'done' END, '/sample/' || (i % 40), i, i,
      CASE WHEN i % 10 = 0 THEN NULL ELSE i END FROM n`)
})

afterAll(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** The median of SAMPLES timed calls after WARMUPS untimed ones, in milliseconds. */
function median(work: () => unknown): number {
  for (let i = 0; i < WARMUPS; i++) work()
  const times = Array.from({ length: SAMPLES }, () => {
    const started = performance.now()
    work()
    return performance.now() - started
  })
  return times.sort((a, b) => a - b)[Math.floor(SAMPLES / 2)]!
}

it(`prints what one change costs on a board of ${RUNS} runs`, () => {
  const changed = ['run-1000']
  const board = boardProjection(db, () => ({}))
  const rows = board.read()
  expect(rows.length).toBeGreaterThan(0)

  const results = {
    'whole board read (what an unnamed change costs each consumer)': median(() => boardRows(db, [], {})),
    'one named run read (what the window reads for a named change)': median(() => boardRows(db, [], { only: 'runs', runIds: changed })),
    'shared projection read after a named change (one read for the menu bar, dot and iPhone)': median(() => {
      board.changed({ kind: 'sessions', runIds: changed })
      board.read()
    }),
    'shared projection read with nothing changed': median(() => board.read()),
    'shared projection read after an unnamed change (a rebuild)': median(() => {
      board.changed({ kind: 'sessions' })
      board.read()
    }),
  }
  console.table(Object.fromEntries(Object.entries(results).map(([name, ms]) => [name, { 'median ms': Number(ms.toFixed(3)) }])))
})
