// What a change costs on a large board, printed as a table. It asserts no time: the suite's tests count reads,
// renders and process starts, which hold under any machine load.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { menuState } from '../../src/main/menuBar/menuBar'
import { boardProjection } from '../../src/main/boardProjection'
import { boardRows } from '../../src/main/outside/file'
import { macOSBlocks } from '../../src/main/folderGrant'
import { mobileHome } from '../../src/main/mobile/home'
import type { MobileDeps } from '../../src/main/mobile/run'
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

  const menu = menuState(board, () => [])
  menu(false)
  const results = {
    'menu quiet tick': median(() => menu(true)),
    'menu after a named change': median(() => {
      board.changed({ kind: 'sessions', runIds: changed })
      menu(false)
    }),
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


it(`prints phone Home costs for ${RUNS} runs with completion controls`, async () => {
  const projection = boardProjection(db, () => ({}))
  db.prepare(`UPDATE runs SET started_at = ? + started_at, last_event_at = ? + last_event_at,
    done_at = ? + done_at, permission_profile = 'auto'`).run(...Array<number>(3).fill(Date.now() - RUNS))
  const unused = () => { throw new Error('This fixture only reads the board') }
  const deps: MobileDeps = {
    db, displayBoard: projection, home: root, sources: [], folderChecks: macOSBlocks(),
    supervisor: {
      startRun: unused, continueRun: unused, readHistory: unused, answer: unused,
      terminalHolds: () => false, folderChangeBusy: () => null,
      boardHolders: () => ({ terminals: new Set(), codex: new Set() }),
    },
    claude: { currentRequest: () => undefined },
    interactive: () => true,
    saveSessionDone: unused,
  }
  const connect = () => mobileHome(deps, 'phone', () => true)
  const request = { action: 'read', includeDone: true, trackBoard: true }
  const home = connect()
  expect(await home('phone', request)).toMatchObject({ status: 'ok', boardDigest: expect.any(String) })

  async function sample(work: () => Promise<unknown>) {
    const times = []
    for (let i = 0; i < WARMUPS + SAMPLES; i++) {
      const started = performance.now()
      await work()
      if (i >= WARMUPS) times.push(performance.now() - started)
    }
    return Number(times.sort((a, b) => a - b)[Math.floor(SAMPLES / 2)]!.toFixed(3))
  }
  let writes = 0
  const rename = db.prepare("UPDATE runs SET generated_title = ? WHERE id = 'run-1'")
  const results = {
    'phone Home, first read on a connection': await sample(() => connect()('phone', request)),
    'phone Home, unchanged first page': await sample(() => home('phone', request)),
    'phone Home, unchanged offset 30': await sample(() => home('phone', { ...request, offset: 30 })),
    'phone Home, one changed row': await sample(() => {
      rename.run('Example ' + ++writes)
      projection.changed({ kind: 'sessions', runIds: ['run-1'] })
      return home('phone', request)
    }),
  }
  console.table(Object.fromEntries(Object.entries(results).map(([name, ms]) => [name, { 'median ms': ms }])))
})
