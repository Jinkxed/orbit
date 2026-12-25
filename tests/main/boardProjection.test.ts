// @vitest-environment node
import { StatementSync, type DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { boardProjection } from '../../src/main/boardProjection'
import { DotUpdates } from '../../src/main/dot/updates'
import { MenuBar, menuState, needsYouItems, SETTLE_MS, TICK_MS, type MenuBarDeps } from '../../src/main/menuBar/menuBar'
import { mobileAlerts } from '../../src/main/mobile/alerts'
import { mobileHome, mobileSummary } from '../../src/main/mobile/home'
import { boardRows, dismissOutsideSession } from '../../src/main/outside/file'
import { boardLayout, makeGroup, setPinned, ungroup } from '../../src/main/store/board'
import { openDb } from '../../src/main/store/db'
import { upsertExternalSession } from '../../src/main/store/external'
import { answerPending, openPending, setRunDone } from '../../src/main/store/runs'
import * as placement from '../../src/shared/board'
import { PREVIOUS_MS, RECENT_MS } from '../../src/shared/outside'
import type { ChangeEvent } from '../../src/shared/types'
import { pilot } from './mobile/host'
import { outsideSession } from './outside/builders'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function insert(db: DatabaseSync, id: number, parent?: number) {
  db.prepare(`INSERT INTO runs (id, instruction, provider, native_ref, status, folder, started_at, parent_ref)
    VALUES (?, 'Example', 'codex', ?, 'running', '/sample', ?, ?)`)
    .run('r' + id, 'ref' + id, Date.now(), parent ? 'codex:ref' + parent : null)
}

function reads() {
  const all = vi.spyOn(StatementSync.prototype, 'all')
  const get = vi.spyOn(StatementSync.prototype, 'get')
  return () => {
    const sql = [...all.mock.contexts, ...get.mock.contexts].map(s => (s as StatementSync).sourceSQL)
    const count = all.mock.results.reduce((n, result) => n + result.value.length, get.mock.calls.length)
    get.mockRestore()
    all.mockRestore()
    return { sql, count }
  }
}

it('shares one named patch across the menu, dot, Home and alerts, whichever reads first', async () => {
  const h = await pilot()
  onTestFinished(h.dispose)
  const { db } = h.deps
  for (let i = 1; i <= 50; i++) insert(db, i, i === 1 ? 2 : undefined)
  for (let i = 1; i <= 20; i++) setPinned(db, 'codex:ref' + i, true)
  const board = boardProjection(db, () => ({}))
  const deps = { ...h.deps, claude: { currentRequest: () => undefined }, displayBoard: board }
  const home = mobileHome(deps, 'phone', () => true)
  const alerts = mobileAlerts(deps, 'phone')
  const menu = menuState(board, () => [])
  const dot = new DotUpdates({
    rows: board.read, enabled: () => true, ready: () => false, agentWork: () => ({ cursor: 0, tasks: [] }),
    send: async () => {}, onError: e => { throw e },
  })
  onTestFinished(() => dot.dispose())
  const consumers = [
    () => menu(false), () => dot.check(), () => home('phone', { action: 'read' }), () => alerts.summary(),
  ]
  menu(false)
  for (const first of consumers) {
    db.prepare("UPDATE runs SET last_event_at = ? WHERE id = 'r1'").run(Date.now())
    board.changed({ kind: 'sessions', runIds: ['r1'] })
    const finish = reads()
    await first()
    for (const other of consumers) if (other !== first) await other()
    const { sql } = finish()
    const runs = sql.filter(q => q.includes('approval.id AS approval_id'))
    expect(sql.filter(q => q.includes('FROM board_cards'))).toEqual([])
    expect(runs).toHaveLength(1)
    expect(runs[0]).toContain('WHERE r.id IN')
    // A rebuilt eligible list can also use an IN query, with every eligible id.
    expect(sql.some(q => /FROM runs(?: r)? WHERE (?:r\.)?origin/i.test(q))).toBe(false)
    expect(sql.filter(q => /UNION ALL SELECT provider, native_ref|WHERE es.state = \?/i.test(q))).toEqual([])
  }
})

it('ages the settled menu with no SQL, including layout and notifications', () => {
  vi.useFakeTimers()
  const db = openDb(':memory:')
  onTestFinished(() => db.close())
  insert(db, 1)
  openPending(db, 'r1', { kind: 'approval', providerRequestId: 'ask', prompt: {} })
  vi.setSystemTime(Date.now() + RECENT_MS - TICK_MS)
  const tray = { onClick: vi.fn(), setAttention: vi.fn(), setToolTip: vi.fn(), popUp: vi.fn(), destroy: vi.fn() }
  let failed = false
  const bar = new MenuBar({
    state: menuState(boardProjection(db, () => ({})), () => {
      if (!failed) {
        failed = true
        throw new Error('busy')
      }
      db.prepare('SELECT 1').get()
      return []
    }),
    tray, actions: {} as MenuBarDeps['actions'], log: vi.fn(),
  })
  onTestFinished(() => bar.dispose())
  bar.start()
  expect(tray.setAttention).not.toHaveBeenCalled()
  vi.advanceTimersByTime(SETTLE_MS)
  expect(tray.setAttention).toHaveBeenLastCalledWith('needs-you')
  const finish = reads()
  vi.advanceTimersByTime(TICK_MS)
  expect(finish().sql).toEqual([])
  expect(tray.setAttention).toHaveBeenLastCalledWith(null)
})

it('uses indexed parent lookups of constant size for streaming side sessions', () => {
  const db = openDb(':memory:')
  onTestFinished(() => db.close())
  insert(db, 1, 2)
  insert(db, 2)
  const measure = () => {
    const finish = reads()
    const rows = boardRows(db, [], { only: 'runs', runIds: ['r1'], placementOnly: true })
    const result = finish()
    expect(rows[0].parentId).toBe('r2')
    const lookups = result.sql.filter(q => q.includes('WHERE provider = ? AND native_ref = ?'))
    expect(lookups).toHaveLength(2)
    for (const q of lookups) {
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + q).all('codex', 'ref2')
      expect(plan[0].detail).toMatch(/SEARCH .* USING .*INDEX .*provider=.*native_ref=/)
    }
    return result
  }
  const small = measure()
  for (let i = 3; i <= 1002; i++) insert(db, i, i - 1)
  expect(measure()).toEqual(small)
})

it('carries managed launch origin in a named patch with the same reads as an ordinary session', () => {
  const db = openDb(':memory:')
  onTestFinished(() => db.close())
  for (let i = 1; i <= 100; i++) insert(db, i)
  const board = boardProjection(db, () => ({}))
  board.read()

  const patch = (managed: boolean) => {
    db.prepare("UPDATE runs SET started_by_managed_agent = ? WHERE id = 'r1'").run(Number(managed))
    board.changed({ kind: 'sessions', runIds: ['r1'] })
    const finish = reads()
    const row = board.read().find(row => row.id === 'r1')
    const result = finish()
    expect(row?.startedByManagedAgent).toBe(managed ? true : undefined)
    expect(result.sql.filter(q => q.includes('approval.id AS approval_id'))).toEqual([expect.stringContaining('WHERE r.id IN')])
    expect(result.sql.every(q => !/managed_runs|managed_attempts/i.test(q))).toBe(true)
    return result
  }
  expect(patch(true)).toEqual(patch(false))
})

it('matches fresh rows, layout, menu, Home and alert states after every seeded change', async () => {
  const h = await pilot()
  onTestFinished(h.dispose)
  vi.useFakeTimers({ toFake: ['Date'] })
  const { db } = h.deps
  let size = 5
  for (let i = 1; i <= size; i++) insert(db, i)
  const held = new Set<string>()
  const desktop = () => ({
    approvalFor: (_: string, ref: string) => held.has(ref) ? { id: 'hold', cut: null, expandable: false } : undefined,
  })
  const board = boardProjection(db, desktop)
  const fresh = { ...h.deps, interactive: () => true, claude: { currentRequest: () => undefined } }
  const projected = { ...fresh, displayBoard: board }
  const menu = menuState(board, () => [])
  const home = mobileHome(projected, 'phone', () => true)
  const full = mobileHome(fresh, 'phone', () => true)
  const request = { action: 'read', trackBoard: true }
  let seed = 917
  const pick = (n: number) => (seed = seed * 16807 % 2147483647) % n
  let group: string | undefined
  let outside: string | undefined
  for (let i = 0; i < 100; i++) {
    const n = 3 + pick(size - 2)
    const id = 'r' + n
    const ref = 'ref' + n
    const key = 'codex:' + ref
    let event: ChangeEvent | undefined = { kind: 'sessions', runIds: [id] }
    switch (pick(10)) {
      case 0:
        insert(db, ++size, n)
        event = { kind: 'sessions', runIds: ['r' + size] }
        break
      case 1: {
        const pending = openPending(db, id, { providerRequestId: 'ask', kind: 'approval', prompt: {} })
        if (pick(2)) answerPending(db, pending.id)
        break
      }
      case 2:
        setPinned(db, key, !!pick(2))
        event = { kind: 'board' }
        break
      case 3:
        if (group) {
          ungroup(db, group)
          group = undefined
        }
        else group = makeGroup(db, ['codex:ref1', 'codex:ref2'], 'Examples').id
        event = { kind: 'board' }
        break
      case 4:
        db.prepare('UPDATE runs SET parent_ref = ? WHERE id = ?').run('codex:ref' + (1 + pick(2)), id)
        break
      case 5:
        setRunDone(db, id, !!pick(2))
        break
      case 6:
        vi.setSystemTime(Date.now() + (pick(2) ? PREVIOUS_MS : RECENT_MS))
        event = undefined
        break
      case 7:
        if (outside) {
          dismissOutsideSession(db, outside)
          outside = undefined
        }
        else outside = upsertExternalSession(db, outsideSession({ lastActivityAt: Date.now() })).id
        event = { kind: 'outside' }
        break
      case 8:
        if (held.has(ref)) held.delete(ref)
        else held.add(ref)
        break
      case 9:
        db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(Date.now(), id)
        event = { kind: 'sessions', runIds: [], heartbeatIds: [id] }
    }
    if (event) board.changed(event)
    const rows = boardRows(db, [], { placementOnly: true, ...desktop() })
    const layout = boardLayout(db)
    expect(board.read()).toEqual(rows)
    expect(board.layout()).toEqual(layout)
    expect(menu(!event && i > 0).needsYou).toEqual(needsYouItems(rows, layout, Date.now()))
    expect(await home('phone', request)).toEqual(await full('phone', request))
    expect(mobileSummary(projected)).toEqual(mobileSummary(fresh))
  }
})

it('keeps dot children and desktop approvals out of phone placement and checks actions against live access', async () => {
  const h = await pilot()
  onTestFinished(h.dispose)
  const { db } = h.deps
  insert(db, 1)
  insert(db, 2)
  db.exec("UPDATE runs SET provider = 'dot' WHERE id = 'r2'")
  const board = boardProjection(db, () => ({
    dot: { roomId: 'ref2', jobs: [], taskIds: new Set(['ref1']) },
    approvalFor: (_, ref) => ref === 'ref1' ? { id: 'hold', cut: null, expandable: false } : undefined,
  }))
  let visible = true
  const deps = { ...h.deps, interactive: () => true, providerShown: () => visible, claude: { currentRequest: () => undefined } }
  const home = mobileHome({ ...deps, displayBoard: board }, 'phone', () => true)
  const read = { action: 'read' }
  const page = await home('phone', read) as { status: string; cards: { session: string; pin: { generation: string } }[] }
  expect(board.read().find(row => row.id === 'r1')).toMatchObject({ parentId: 'r2', dotTask: true, needsYou: true })
  expect(page).toEqual(await mobileHome(deps, 'phone', () => true)('phone', read))
  visible = false
  expect(await home('phone', read)).toMatchObject({ cards: [] })
  visible = true
  const card = page.cards.find(c => c.session.startsWith('r1:'))!
  // Change authorization before any broadcast can reach the retained view.
  db.exec("UPDATE runs SET permission_profile = 'full' WHERE id = 'r1'")
  expect(await home('phone', { action: 'pin', session: card.session, generation: card.pin.generation, pinned: true })).toEqual({ status: 'unavailable' })
  expect(await home('phone', { action: 'read', session: card.session })).toEqual({ status: 'unavailable' })
  expect(boardLayout(db).pinned).toEqual([])
})

it('reads only the changed row when a completed phone session moves on Home', async () => {
  const h = await pilot()
  onTestFinished(h.dispose)
  const { db } = h.deps
  for (let i = 1; i <= 50; i++) insert(db, i)
  setPinned(db, 'codex:ref1', true)
  const projection = boardProjection(db, () => ({}))
  const write = vi.fn<NonNullable<Parameters<typeof mobileHome>[0]['saveSessionDone']>>((refs, done) => {
    const ids = refs.map(ref => ref.id)
    for (const id of ids) setRunDone(db, id, done)
    projection.changed({ kind: 'sessions', runIds: ids })
  })
  const home = mobileHome({ ...h.deps, interactive: () => true, claude: { currentRequest: () => undefined },
    displayBoard: projection, saveSessionDone: write }, 'phone', () => true)
  const page = await home('phone', { action: 'read', includeDone: true, pinnedOnly: true }) as {
    status: string; cards: { session: string; completion: { generation: string } }[]
  }
  const card = page.cards.find(row => row.session.startsWith('r1:'))!
  const read = () => home('phone', { action: 'read', pinnedOnly: true, includeDone: true, trackBoard: true })
  const before = await read()
  db.prepare("UPDATE runs SET last_event_at=started_at+1 WHERE id='r1'").run()
  projection.changed({ kind: 'sessions', runIds: ['r1'] })
  expect(await read()).toEqual(before)
  expect(await home('phone', { action: 'sessionDone', session: card.session, generation: card.completion.generation,
    completionChoice: 'mark' })).toEqual({ status: 'ok' })
  expect(write).toHaveBeenCalledExactlyOnceWith([{ type: 'run', id: 'r1' }], true)
  const projected = vi.spyOn(projection, 'home')
  const finish = reads()
  await home('phone', { action: 'read', includeDone: true })
  const { sql } = finish()
  expect(sql.filter(q => q.includes('approval.id AS approval_id'))).toEqual([expect.stringContaining('WHERE r.id IN')])
  expect(sql.some(q => /FROM runs(?: r)? WHERE (?:r\.)?origin/i.test(q))).toBe(false)
  expect(projected).toHaveBeenCalledTimes(1)
  projected.mockClear()
  const finishThread = reads()
  expect(await home('phone', { action: 'read', includeDone: true, session: card.session })).toMatchObject({ completion: { done: true } })
  expect(finishThread().sql.filter(q => q.includes('approval.id AS approval_id'))).toEqual([])
  expect(projected).not.toHaveBeenCalled()
})

it('keeps idle menu ticks, notifications and unrelated named edits out of waiting family placement', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const db = openDb(':memory:')
  onTestFinished(() => db.close())
  for (let i = 1; i <= 120; i++) insert(db, i, i === 2 ? 1 : undefined)
  openPending(db, 'r2', { kind: 'approval', providerRequestId: 'child', prompt: {} })
  openPending(db, 'r4', { kind: 'approval', providerRequestId: 'separate', prompt: {} })
  makeGroup(db, ['codex:ref1', 'codex:ref3'], 'Examples')
  const board = boardProjection(db, () => ({}))
  const menu = menuState(board, () => [])
  const families = vi.spyOn(placement, 'boardFamilies')
  const arrange = vi.spyOn(placement, 'arrangeBoard')
  const initial = menu(false).needsYou
  expect(initial).toHaveLength(2)
  families.mockClear()
  arrange.mockClear()
  vi.setSystemTime(Date.now() + 60_000)
  expect(menu(true).needsYou).toBe(initial)
  board.changed({ kind: 'notifications' })
  expect(menu(false).needsYou).toBe(initial)
  board.changed({ kind: 'sessions', runIds: ['r105'] })
  expect(menu(false).needsYou).toBe(initial)
  expect(families).not.toHaveBeenCalled()
  expect(arrange).not.toHaveBeenCalled()
  board.changed({ kind: 'sessions', runIds: ['r1'] })
  board.read()
  menu(false)
  expect(families.mock.calls.map(([rows]) => rows.map(row => row.id).sort())).toEqual([['r1', 'r2', 'r3']])
  const now = Date.now()
  vi.setSystemTime(now + RECENT_MS)
  expect(menu(true).needsYou).toEqual([])
  vi.setSystemTime(now)
  expect(menu(true).needsYou).toEqual(initial)
})
