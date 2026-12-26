// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dismissOutsideSession, fileOutsideSession, runOpenWays, runRows, openWays, outsideRows, sessionRefKey, type BoardRowOptions } from '../../../src/main/outside/file'
import { searchSessions } from '../../../src/main/outside/sessionSearch'
import type { OutsideSession } from '../../../src/main/outside/sources/types'
import { SessionWatcher } from '../../../src/main/outside/watcher'
import { dbPath } from '../../../src/main/paths'
import { codexBinPath } from '../../../src/main/providers/codex/binary'
import { FakeAdapter } from '../../../src/main/providers/fake'
import type { ProviderHistoryTurn } from '../../../src/main/providers/types'
import { textLine } from '../../../src/shared/text'
import { openDb } from '../../../src/main/store/db'
import { getExternalSession, listExternalSessions, markSeen, setAppStates, setMarkedDone, setTrackedRecord, setWaitingJudgment, upsertExternalSession, markDriven, setOwnRecord } from '../../../src/main/store/external'
import { writeGitProgress } from '../../../src/main/store/gitProgress'
import { setWorkFolder } from '../../../src/main/store/workFolders'
import { createTodo } from '../../../src/main/store/todos'
import { appendEvent, createRun, listEventsForRun, setRunStatus } from '../../../src/main/store/runs'
import { NOW, outsideSession as session } from './builders'
import { REAL_SOURCES, watcherDeps } from './fakeSources'
import { fakeJobs } from '../../fakeJobs'
import { jobsText, stepText } from '../../../src/main/store/external'

const SOURCES = Object.values(REAL_SOURCES)
const FOLDER = '/Users/placeholder/fixture/outside'

let root: string
let db: DatabaseSync
let claude: FakeAdapter
let codex: FakeAdapter
let logs: string[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-file-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  claude = new FakeAdapter('claude')
  codex = new FakeAdapter('codex')
  logs = []
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  delete process.env['CODEX_HOME']
  rmSync(root, { recursive: true, force: true })
})

const deps = () => ({
  readHistory: (provider: 'claude' | 'codex', ref: string) => (provider === 'claude' ? claude : codex).readHistory(ref),
  log: (m: string) => logs.push(m),
})

const turn = (over: Partial<ProviderHistoryTurn>): ProviderHistoryTurn => ({
  userText: 'Placeholder question',
  status: 'completed',
  assistantFinal: 'Placeholder answer',
  startedAt: null,
  endedAt: '2026-11-26T11:59:00.000Z',
  ...over,
})

/** When Orbit stored run `runId`'s newest event of `type` (of `role`, for a message), as a step's turn start reads it. */
const eventStoredAt = (runId: string, type: string, role?: string): string => {
  const where = role ? "AND json_extract(payload, '$.role') = ?" : ''
  const row = db.prepare(`SELECT at FROM events WHERE run_id = ? AND type = ? ${where} ORDER BY seq DESC LIMIT 1`).get(runId, type, ...(role ? [role] : []))
  return new Date((row as { at: number }).at).toISOString()
}

/** Calls that would start or drive a CLI. Filing may only read history. */
const driven = (a: FakeAdapter) => a.calls.filter((c) => c.method !== 'readHistory')

const runCount = () => (db.prepare('SELECT count(*) AS n FROM runs').get() as { n: number }).n

describe('filing outside sessions', () => {
  it('nothing is filed without the file action', async () => {
    const listed = [session(), session({ provider: 'codex', folder: '/Users/placeholder/fixture/elsewhere' })]
    const w = new SessionWatcher(db, watcherDeps({
      listClaude: async () => listed.filter((s) => s.provider === 'claude'),
      listCodex: async () => listed.filter((s) => s.provider === 'codex'),
      housekeeper: () => null,
      onChange: () => {},
      now: () => NOW,
      log: () => {},
    }))

    expect(await w.scan()).toBe(2)
    await w.scan()

    // Listing files nothing: no run, no filed row.
    const rows = listExternalSessions(db)
    expect(rows).toHaveLength(2)
    expect(rows.every((r) => r.state === 'new' && r.runId === null)).toBe(true)
    expect(runCount()).toBe(0)

    // Dismissing files nothing either.
    dismissOutsideSession(db, rows[0]!.id)
    expect(runCount()).toBe(0)
    expect(driven(claude)).toEqual([])
    expect(driven(codex)).toEqual([])
  })

  it('files as a run on the board, importing its last completed turn', async () => {
    const s = session({ title: 'Placeholder desktop title' })
    const { id } = upsertExternalSession(db, s)
    claude.history.set(s.nativeRef, {
      turns: [turn({ userText: 'First question', assistantFinal: 'First answer' }), turn({ userText: 'Second question', assistantFinal: 'Second answer' })],
      lastActivityAt: '2026-11-26T11:59:00.000Z',
    })

    const run = await fileOutsideSession(db, id, deps())

    expect(run).toMatchObject({
      provider: 'claude',
      origin: 'external',
      nativeRef: s.nativeRef,
      folder: FOLDER,
      model: 'unknown',
      permissionProfile: 'auto',
      title: 'Placeholder desktop title',
      status: 'idle',
      hasOutput: true,
    })
    expect(getExternalSession(db, id)).toMatchObject({ state: 'filed', runId: run.id })
    expect(db.prepare('SELECT instruction FROM runs WHERE id = ?').get(run.id)).toEqual({ instruction: 'Placeholder desktop title' })
    // Only the last completed turn is imported: its user message, then its final answer, both replayed (read, not seen live).
    expect(listEventsForRun(db, run.id)).toEqual([
      { type: 'message', role: 'user', text: 'Second question', final: true, replayed: true },
      { type: 'message', role: 'assistant', text: 'Second answer', final: true, replayed: true },
    ])
    // Filing read the record and drove nothing.
    expect(claude.calls).toEqual([{ method: 'readHistory', nativeRef: s.nativeRef }])
  })

  it('uses the first message as the instruction when the session has no title, without slash-command markup', async () => {
    const s = session({
      firstMessage: '<command-message>review is running…</command-message>\n<command-name>/review</command-name>\n<command-args>the draft</command-args>',
    })
    const { id } = upsertExternalSession(db, s)
    const run = await fileOutsideSession(db, id, deps())
    expect((db.prepare('SELECT instruction FROM runs WHERE id = ?').get(run.id) as { instruction: string }).instruction).toBe('/review the draft')
  })

  it('a turn in progress files as running and still imports the last completed turn', async () => {
    const s = session({ provider: 'codex', nativeRef: '019a0000-0000-7000-8000-00000000abcd' })
    const { id } = upsertExternalSession(db, s)
    codex.history.set(s.nativeRef, {
      turns: [turn({ userText: 'Done question', assistantFinal: 'Done answer' }), turn({ userText: 'Ongoing', status: 'in_progress', assistantFinal: null, endedAt: null })],
      lastActivityAt: '2026-11-26T11:59:30.000Z',
      precision: 's',
    })

    const run = await fileOutsideSession(db, id, deps())

    // The earlier completed turn's answer is output to see, even while the next turn runs.
    expect(run).toMatchObject({ provider: 'codex', origin: 'external', status: 'running', hasOutput: true })
    expect(listEventsForRun(db, run.id)).toEqual([
      { type: 'message', role: 'user', text: 'Done question', final: true, replayed: true },
      { type: 'message', role: 'assistant', text: 'Done answer', final: true, replayed: true },
    ])
    expect(driven(codex)).toEqual([])
  })

  it('a history read failure leaves the run idle without output and logs it', async () => {
    const { id } = upsertExternalSession(db, session())
    claude.historyError = new Error('placeholder read failure')

    const run = await fileOutsideSession(db, id, deps())

    expect(run).toMatchObject({ status: 'idle', hasOutput: false, origin: 'external' })
    expect(listEventsForRun(db, run.id)).toEqual([])
    expect(getExternalSession(db, id)).toMatchObject({ state: 'filed', runId: run.id })
    expect(logs.join('\n')).toContain('placeholder read failure')
  })

  it('a session with no record files idle without output', async () => {
    const { id } = upsertExternalSession(db, session())
    const run = await fileOutsideSession(db, id, deps())
    expect(run).toMatchObject({ status: 'idle', hasOutput: false })
    expect(listEventsForRun(db, run.id)).toEqual([])
  })

  it('filing twice creates one run', async () => {
    const s = session()
    const { id } = upsertExternalSession(db, s)
    claude.history.set(s.nativeRef, { turns: [turn({})], lastActivityAt: '2026-11-26T11:59:00.000Z' })

    const [first, second] = await Promise.all([fileOutsideSession(db, id, deps()), fileOutsideSession(db, id, deps())])
    const third = await fileOutsideSession(db, id, deps())

    expect(second.id).toBe(first.id)
    expect(third.id).toBe(first.id)
    expect(runCount()).toBe(1)
    expect(listEventsForRun(db, first.id)).toHaveLength(2)
    expect(claude.callsOf('readHistory')).toHaveLength(1)
  })

  it('dismissed sessions stay hidden after a rescan', async () => {
    const s = session()
    let listed = [s]
    const w = new SessionWatcher(db, watcherDeps({
      listClaude: async () => listed,
      listCodex: async () => [],
      housekeeper: () => null,
      onChange: () => {},
      now: () => NOW,
      log: () => {},
    }))
    await w.scan()
    const [row] = listExternalSessions(db)
    dismissOutsideSession(db, row!.id)
    expect(outsideRows(db, '/Users/placeholder', SOURCES)).toEqual([])

    // The session is active again and listed again: it stays dismissed.
    listed = [{ ...s, lastActivityAt: NOW - 1_000, firstMessage: 'Placeholder outside ask, later' }]
    await w.scan()
    expect(outsideRows(db, '/Users/placeholder', SOURCES)).toEqual([])
    expect(getExternalSession(db, row!.id)).toMatchObject({ state: 'dismissed', runId: null })

    // A dismissed session cannot be filed, and dismissing again changes nothing.
    await expect(fileOutsideSession(db, row!.id, deps())).rejects.toThrow(/dismissed/)
    dismissOutsideSession(db, row!.id)
    expect(runCount()).toBe(0)
  })

  it('a filed session cannot be dismissed, and unknown ids are rejected', async () => {
    const { id } = upsertExternalSession(db, session())
    const run = await fileOutsideSession(db, id, deps())
    dismissOutsideSession(db, id)
    expect(getExternalSession(db, id)).toMatchObject({ state: 'filed', runId: run.id })
    await expect(fileOutsideSession(db, 'missing', deps())).rejects.toThrow(/Unknown outside session/)
    expect(runCount()).toBe(1)
  })

  it('a turn in progress with no completed turn before it files as running without output', async () => {
    const s = session()
    const { id } = upsertExternalSession(db, s)
    claude.history.set(s.nativeRef, { turns: [turn({ status: 'in_progress', assistantFinal: null, endedAt: null })], lastActivityAt: null })
    const run = await fileOutsideSession(db, id, deps())
    expect(run).toMatchObject({ status: 'running', hasOutput: false })
    expect(listEventsForRun(db, run.id)).toEqual([])
  })

  it("caps a long first message at 500 characters in the run's instruction", async () => {
    const { id } = upsertExternalSession(db, session({ firstMessage: 'x'.repeat(2_000) }))
    const run = await fileOutsideSession(db, id, deps())
    const { instruction } = db.prepare('SELECT instruction FROM runs WHERE id = ?').get(run.id) as { instruction: string }
    expect(Array.from(instruction)).toHaveLength(500)
    expect(instruction).toBe(`${'x'.repeat(499)}…`)
  })

  it('a session without a folder files with none', async () => {
    const { id } = upsertExternalSession(db, session({ folder: null }))
    const run = await fileOutsideSession(db, id, deps())
    expect(run.folder).toBe('')
  })
})

describe('outsideRows', () => {
  it('a first message is cut for showing, and no row carries a copy of it for search; search still reads it whole', () => {
    const long = upsertExternalSession(db, session({ firstMessage: `${'x'.repeat(600)}\nzebracorn`, lastActivityAt: NOW - 1_000 })).id
    const short = upsertExternalSession(db, session({ nativeRef: 'short-ref', firstMessage: 'short ask', lastActivityAt: NOW - 2_000 })).id
    const rows = outsideRows(db, '/Users/placeholder', SOURCES)
    const longRow = rows.find((r) => r.id === long)!
    expect(Array.from(longRow.firstMessage)).toHaveLength(500)
    expect(longRow.firstMessage).not.toContain('zebracorn')
    expect(rows.find((r) => r.id === short)!.firstMessage).toBe('short ask')
    expect(searchSessions(db, '/Users/placeholder', 'zebracorn').map((h) => h.id)).toEqual([long])
  })

  it('lists new sessions newest first, one plain line each, folders relative to home', () => {
    const older = upsertExternalSession(db, session({ folder: '/Users/placeholder/projects/app', lastActivityAt: NOW - 120_000 })).id
    const newer = upsertExternalSession(
      db,
      session({
        provider: 'codex',
        folder: '/Users/placeholder',
        firstMessage: '<command-name>/plan</command-name>\n<command-args>the  migration\nnext</command-args>',
        lastActivityAt: NOW - 1_000,
      }),
    ).id
    const outside = upsertExternalSession(db, session({ folder: '/Users/placeholderx/app', title: 'Placeholder title' })).id

    const rows = outsideRows(db, '/Users/placeholder', SOURCES)

    expect(rows.map((r) => r.id)).toEqual([newer, outside, older])
    expect(rows[0]).toEqual({
      id: newer,
      kind: 'outside',
      provider: 'codex',
      title: null,
      sync: null,
      firstMessage: '/plan the migration next',
      folder: '~',
      extraFolders: [],
      lastActivityAt: new Date(NOW - 1_000).toISOString(),
      lastTurn: null,
      recordActivityAt: null,
      processRunning: null,
      opensIn: 'codex',
      resumeCommand: expect.stringMatching(new RegExp(`^${codexBinPath()} resume `)),
      needsYou: false,
      seenAt: null,
      markedDoneAt: null,
      parentId: null,
      cardKey: `codex:${getExternalSession(db, newer)!.nativeRef}`,
      // Its record not read for usage yet: nothing so far.
      cost: { usd: 0, unpriced: [], partial: true },
    })
    expect(rows[0]!.cardKey).toBe(sessionRefKey('codex', getExternalSession(db, newer)!.nativeRef))
    expect(rows[1]!.folder).toBe('/Users/placeholderx/app')
    expect(rows[1]!.title).toBe('Placeholder title')
    expect(rows[2]).toMatchObject({ folder: '~/projects/app' })
  })

  it('names the worktree a session or run started in, its path from ~; none outside one', async () => {
    process.env['CODEX_HOME'] = '/Users/placeholder/.codex'
    const tree = upsertExternalSession(db, session({ folder: '/Users/placeholder/code/app/.claude/worktrees/fix-login/src' })).id
    const plain = upsertExternalSession(db, session()).id
    const run = await fileOutsideSession(db, upsertExternalSession(db, session({ folder: '/Users/placeholder/.codex/worktrees/46f4/app' })).id, {
      readHistory: async () => null,
    })
    const rows = new Map(outsideRows(db, '/Users/placeholder', SOURCES).map((r) => [r.id, r]))
    expect(rows.get(tree)!.worktree).toEqual({ name: 'fix-login', path: '~/code/app/.claude/worktrees/fix-login' })
    expect(rows.get(plain)!).not.toHaveProperty('worktree')
    expect(runRows(db, '/Users/placeholder', SOURCES).find((r) => r.id === run.id)!.worktree).toEqual({ name: '46f4', path: '~/.codex/worktrees/46f4/app' })
  })

  it("carries its folder's stored git progress, keyed by the absolute folder; none for a folder never read", async () => {
    const wt = '/Users/placeholder/code/app/.claude/worktrees/fix-login'
    const reading = { branch: 'fix-login', headSha: 'abcdef0123456789abcdef0123456789abcdef01', changed: 0, ahead: 2, base: 'main', commonDir: '/Users/placeholder/code/app/.git', toplevel: wt }
    writeGitProgress(db, wt, { ...reading, state: 'committed' })
    const tracked = upsertExternalSession(db, session({ folder: wt })).id
    const plain = upsertExternalSession(db, session()).id
    const run = await fileOutsideSession(db, upsertExternalSession(db, session({ folder: wt })).id, { readHistory: async () => null })
    const progress = { branch: 'fix-login', head: 'abcdef0', state: 'committed', changed: 0, ahead: 2, base: 'main', gone: false }
    const rows = new Map(outsideRows(db, '/Users/placeholder', SOURCES).map((r) => [r.id, r]))
    expect(rows.get(tracked)!.git).toEqual(progress)
    expect(rows.get(plain)!).not.toHaveProperty('git')
    expect(runRows(db, '/Users/placeholder', SOURCES).find((r) => r.id === run.id)!.git).toEqual(progress)
  })

  it("names a run's route when its model takes one (OpenRouter's), and none on a provider's own model", () => {
    const routed = createRun(db, { instruction: 'Routed', provider: 'codex', model: 'openrouter/auto-code', effort: null, permissionProfile: 'auto', folder: FOLDER, status: 'idle' })
    const own = createRun(db, { instruction: 'Own', provider: 'codex', model: 'gpt-6.1-terra', effort: null, permissionProfile: 'auto', folder: FOLDER, status: 'idle' })
    const rows = new Map(runRows(db, '/Users/placeholder', SOURCES).map((r) => [r.id, r]))
    expect(rows.get(routed.id)!.route).toBe('openrouter')
    expect(rows.get(own.id)!).not.toHaveProperty('route')
  })

  it('a session that moved into a worktree shows that worktree and its git progress, still named by the folder it started in', async () => {
    const repo = '/Users/placeholder/code/app'
    const wt = `${repo}/.claude/worktrees/fix-login`
    writeGitProgress(db, repo, { branch: 'main', headSha: 'abcdef0123456789abcdef0123456789abcdef01', state: 'clean', changed: 0, ahead: 0, base: 'main', commonDir: `${repo}/.git`, toplevel: repo })
    writeGitProgress(db, wt, { branch: 'fix-login', headSha: 'fedcba9876543210fedcba9876543210fedcba98', state: 'committed', changed: 0, ahead: 1, base: 'main', commonDir: `${repo}/.git`, toplevel: wt })
    const moved = session({ folder: repo })
    const movedId = upsertExternalSession(db, moved).id
    const stayed = upsertExternalSession(db, session({ folder: repo })).id
    const movedRun = session({ folder: repo })
    const run = await fileOutsideSession(db, upsertExternalSession(db, movedRun).id, { readHistory: async () => null })
    setWorkFolder(db, moved.nativeRef, repo, wt)
    setWorkFolder(db, movedRun.nativeRef, repo, wt)
    const rows = new Map(outsideRows(db, '/Users/placeholder', SOURCES).map((r) => [r.id, r]))
    expect(rows.get(movedId)).toMatchObject({ folder: '~/code/app', worktree: { name: 'fix-login', path: '~/code/app/.claude/worktrees/fix-login' }, git: { branch: 'fix-login' } })
    expect(rows.get(stayed)).toMatchObject({ folder: '~/code/app', git: { branch: 'main' } })
    expect(rows.get(stayed)).not.toHaveProperty('worktree')
    expect(runRows(db, '/Users/placeholder', SOURCES).find((r) => r.id === run.id)).toMatchObject({
      folder: '~/code/app',
      worktree: { name: 'fix-login' },
      git: { branch: 'fix-login' },
    })
  })

  it("names a child's parent by its row id while the parent is tracked; a dismissed parent is none", () => {
    const parent = session()
    const parentId = upsertExternalSession(db, parent).id
    const child = upsertExternalSession(db, session({ parentRef: parent.nativeRef })).id
    const otherProvider = upsertExternalSession(db, session({ provider: 'codex', parentRef: parent.nativeRef })).id
    const byId = () => new Map(outsideRows(db, '/Users/placeholder', SOURCES).map((r) => [r.id, r.parentId]))
    expect(byId().get(child)).toBe(parentId)
    expect(byId().get(parentId)).toBeNull()
    expect(byId().get(otherProvider)).toBeNull()
    dismissOutsideSession(db, parentId)
    expect(byId().get(child)).toBeNull()
    expect(outsideRows(db, '', [], { placementOnly: true }).find(r => r.id === child)?.unlistedParent).toBe(true)
  })

  it('retains an unresolved desktop spawn marker for briefing eligibility, even after filing', async () => {
    const child = session()
    const { id } = upsertExternalSession(db, child)
    setAppStates(db, 'claude', new Map([[child.nativeRef, {
      desktopSessionId: 'local_child', lastFocusedAt: null, awaitingPerson: false, parentRef: null, spawned: true,
    }]]))
    expect(outsideRows(db, '', [], { placementOnly: true }).find(r => r.id === id)?.unlistedParent).toBe(true)
    const run = await fileOutsideSession(db, id, { readHistory: async () => null })
    expect(runRows(db, '', [], { placementOnly: true }).find(r => r.id === run.id)?.unlistedParent).toBe(true)
  })

  it('a side session continued in Orbit as a run stays under its parent', async () => {
    const parent = session()
    const parentId = upsertExternalSession(db, parent).id
    const child = upsertExternalSession(db, session({ parentRef: parent.nativeRef })).id
    const run = await fileOutsideSession(db, child, { readHistory: async () => null })
    const runRow = runRows(db, '/Users/placeholder', SOURCES).find((r) => r.id === run.id)!
    expect(runRow.parentId).toBe(parentId)
    dismissOutsideSession(db, parentId)
    expect(runRows(db, '', [], { placementOnly: true }).find(r => r.id === run.id)?.unlistedParent).toBe(true)
    expect(db.prepare('SELECT parent_ref FROM runs WHERE id = ?').get(run.id)).toEqual({ parent_ref: `claude:${parent.nativeRef}` })
  })

  it('caps the first message at 500 characters with an ellipsis', () => {
    upsertExternalSession(db, session({ firstMessage: `${'y'.repeat(600)} tail` }))
    upsertExternalSession(db, session({ firstMessage: 'z'.repeat(500), lastActivityAt: NOW - 600_000 }))
    const [long, exact] = outsideRows(db, '/Users/placeholder', SOURCES)
    expect(long!.firstMessage).toBe(`${'y'.repeat(499)}…`)
    expect(exact!.firstMessage).toBe('z'.repeat(500))
  })
})

describe('opening a session in its app', () => {
  const s = (over: { provider: 'claude' | 'codex'; nativeRef?: string; desktopSessionId?: string | null }) => ({
    nativeRef: '00000002-0000-7000-8000-000000000211',
    desktopSessionId: null,
    startedIn: null,
    ...over,
  })

  it('a Codex thread opens in the Codex app by its thread id', () => {
    expect(openWays(SOURCES, s({ provider: 'codex' }))).toEqual({
      url: 'codex://threads/00000002-0000-7000-8000-000000000211',
      resume: `${codexBinPath()} resume 00000002-0000-7000-8000-000000000211`,
    })
  })

  it('a Claude desktop session opens in Claude by its desktop id', () => {
    const desktop = s({ provider: 'claude', desktopSessionId: 'local_1af9b8ea-095f-4c11-8d55-000000000001' })
    expect(openWays(SOURCES, desktop).url).toBe('claude://code/continue?session=local_1af9b8ea-095f-4c11-8d55-000000000001')
  })

  it('a Claude session run in a terminal has no app (it resumes there); an id that is not plain builds no link', () => {
    expect(openWays(SOURCES, s({ provider: 'claude' }))).toEqual({ url: null, resume: 'claude --resume 00000002-0000-7000-8000-000000000211' })
    expect(openWays(SOURCES, s({ provider: 'codex', nativeRef: '../../etc?x=1' }))).toEqual({ url: null, resume: null })
    expect(openWays(SOURCES, s({ provider: 'claude', nativeRef: '../../etc?x=1' }))).toEqual({ url: null, resume: null })
  })

  it("a run Orbit started on OpenRouter offers neither the Codex app nor `codex resume`: its model provider is only Orbit's to give", () => {
    const ref = '00000002-0000-7000-8000-000000000211'
    const ways = { url: `codex://threads/${ref}`, resume: `${codexBinPath()} resume ${ref}` }
    expect(runOpenWays(SOURCES, { provider: 'codex', nativeRef: ref, model: 'openrouter/auto-code', origin: 'orbit' })).toEqual({ url: null, resume: null })
    expect(runOpenWays(SOURCES, { provider: 'codex', nativeRef: ref, model: 'gpt-6.2-sol', origin: 'orbit' })).toEqual(ways)
    // One taken over from outside, on OpenRouter through the user's own Codex config, opens there as before.
    expect(runOpenWays(SOURCES, { provider: 'codex', nativeRef: ref, model: 'openrouter/auto', origin: 'external' })).toEqual(ways)
  })
})

describe('which board rows open in an app', () => {
  it('a terminal Claude session has no app to open it in; a desktop one opens in Claude; a Codex thread in Codex', () => {
    const terminal = upsertExternalSession(db, session()).id
    const desktop = session()
    const desktopId = upsertExternalSession(db, desktop).id
    setAppStates(db, 'claude', new Map([[desktop.nativeRef, { desktopSessionId: 'local_placeholder-desktop', lastFocusedAt: null, awaitingPerson: false, parentRef: null }]]))
    const thread = upsertExternalSession(db, session({ provider: 'codex', nativeRef: '00000002-0000-7000-8000-000000000211' })).id
    const rows = new Map(outsideRows(db, '/Users/placeholder', SOURCES).map((r) => [r.id, r]))
    expect(rows.get(terminal)).toMatchObject({ opensIn: null, resumeCommand: expect.stringMatching(/^claude --resume /) })
    expect(rows.get(desktopId)!.opensIn).toBe('claude')
    expect(rows.get(thread)!.opensIn).toBe('codex')
  })
})

describe('app states', () => {
  it('are recorded on the named provider\'s rows only', () => {
    const ref = '00000002-0000-7000-8000-000000000212'
    const claudeRow = upsertExternalSession(db, session({ nativeRef: ref })).id
    const codexRow = upsertExternalSession(db, session({ provider: 'codex', nativeRef: ref })).id
    const state = new Map([[ref, { desktopSessionId: 'local_placeholder-bound', lastFocusedAt: 3_000, awaitingPerson: true, parentRef: null }]])
    expect(setAppStates(db, 'claude', state)).toBe(true)
    expect(getExternalSession(db, claudeRow)).toMatchObject({ desktopSessionId: 'local_placeholder-bound', desktopAwaiting: true, seenAt: 3_000 })
    expect(getExternalSession(db, codexRow)).toMatchObject({ desktopSessionId: null, desktopAwaiting: false, seenAt: null })
  })
})

describe('waiting and seen on the board row', () => {
  const row = (id: string) => outsideRows(db, '/Users/placeholder', SOURCES).find((r) => r.id === id)!

  it('needs you while a question waits mid-turn, or after the desktop app quit while it waited', () => {
    const asked = upsertExternalSession(db, session()).id
    setTrackedRecord(db, asked, { lastTurn: 'in_progress', recordActivityAt: NOW, awaitingUser: true, jobsText: null, sig: null })
    expect(row(asked).needsYou).toBe(true)
    // The next read finds it answered.
    setTrackedRecord(db, asked, { lastTurn: 'in_progress', recordActivityAt: NOW + 1_000, awaitingUser: false, jobsText: null, sig: null })
    expect(row(asked).needsYou).toBe(false)

    const quit = session()
    const quitId = upsertExternalSession(db, quit).id
    setAppStates(db, 'claude', new Map([[quit.nativeRef, { desktopSessionId: 'local_placeholder', lastFocusedAt: null, awaitingPerson: true, parentRef: null }]]))
    expect(row(quitId).needsYou).toBe(true)
  })

  it('needs you while its completed turn was judged to wait on Chad, until the record moves on', () => {
    const id = upsertExternalSession(db, session()).id
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW, awaitingUser: false, jobsText: null, sig: null })
    expect(row(id).needsYou).toBe(false)
    setWaitingJudgment(db, id, NOW, true)
    expect(row(id).needsYou).toBe(true)
    // Chad answered where it runs: the newer record no longer waits, judged or not.
    setTrackedRecord(db, id, { lastTurn: 'in_progress', recordActivityAt: NOW + 1_000, awaitingUser: false, jobsText: null, sig: null })
    expect(row(id).needsYou).toBe(false)

    // Judged not to wait: stays out.
    const done = upsertExternalSession(db, session()).id
    setTrackedRecord(db, done, { lastTurn: 'completed', recordActivityAt: NOW, awaitingUser: false, jobsText: null, sig: null })
    setWaitingJudgment(db, done, NOW, false)
    expect(row(done).needsYou).toBe(false)
  })

  it('names why it waits: an approval open in Orbit, then a question card, then a question asked in text; Claude desktop alone names none', () => {
    const waitingOn = (ref: string): BoardRowOptions['approvalFor'] =>
      (_, nativeRef) => nativeRef === ref ? { id: 'held', cut: null, expandable: false } : undefined
    const reason = (id: string, approvalFor?: BoardRowOptions['approvalFor']) =>
      outsideRows(db, '/Users/placeholder', SOURCES, { approvalFor }).find((r) => r.id === id)!.waitingReason

    const asked = session()
    const askedId = upsertExternalSession(db, asked).id
    expect(reason(askedId)).toBeUndefined()
    setTrackedRecord(db, askedId, { lastTurn: 'in_progress', recordActivityAt: NOW, awaitingUser: true, jobsText: null, sig: null })
    expect(reason(askedId)).toBe('question')
    // An approval the hook holds for the same session is the more explicit reason.
    expect(reason(askedId, waitingOn(asked.nativeRef))).toBe('approval')

    const texted = upsertExternalSession(db, session()).id
    setTrackedRecord(db, texted, { lastTurn: 'completed', recordActivityAt: NOW, awaitingUser: false, jobsText: null, sig: null })
    setWaitingJudgment(db, texted, NOW, true)
    expect(reason(texted)).toBe('text')
    // A question card in the same record wins over the judgment.
    setTrackedRecord(db, texted, { lastTurn: 'completed', recordActivityAt: NOW, awaitingUser: true, jobsText: null, sig: null })
    expect(reason(texted)).toBe('question')

    const quit = session()
    const quitId = upsertExternalSession(db, quit).id
    setAppStates(db, 'claude', new Map([[quit.nativeRef, { desktopSessionId: 'local_placeholder', lastFocusedAt: null, awaitingPerson: true, parentRef: null }]]))
    expect(row(quitId).needsYou).toBe(true)
    expect(reason(quitId)).toBeUndefined()
    expect(reason(quitId, waitingOn(quit.nativeRef))).toBe('approval')
  })

  it('carries the background jobs its record last showed running, none once its desktop process is gone', () => {
    const s = session()
    const id = upsertExternalSession(db, s).id
    expect(row(id).jobs).toBeUndefined()
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW, awaitingUser: false, jobsText: jobsText(fakeJobs(3)), sig: null })
    expect(row(id).jobs).toHaveLength(3)
    const host = (hostRunning: boolean | null) => new Map([[s.nativeRef, { desktopSessionId: 'local_placeholder', lastFocusedAt: null, awaitingPerson: false, parentRef: null, hostRunning }]])
    expect(setAppStates(db, 'claude', host(true))).toBe(true)
    expect(row(id).jobs).toHaveLength(3)
    // The process exited: the jobs died with it.
    expect(setAppStates(db, 'claude', host(false))).toBe(true)
    expect(row(id).jobs).toBeUndefined()
    // Unknown again (the process list could not be read): the record and the 6 h rule decide.
    setAppStates(db, 'claude', host(null))
    expect(row(id).jobs).toHaveLength(3)
  })

  it("carries its running turn's latest step as its record last showed it, none once the turn ended", () => {
    const id = upsertExternalSession(db, session()).id
    expect(row(id).step).toBeUndefined()
    const edit = { tool: { name: 'Edit', summary: 'SessionCard.tsx' }, text: null }
    setTrackedRecord(db, id, { lastTurn: 'in_progress', recordActivityAt: NOW, awaitingUser: false, jobsText: null, stepText: stepText(edit), sig: null })
    expect(row(id).step).toEqual(edit)
    setTrackedRecord(db, id, { lastTurn: 'completed', recordActivityAt: NOW + 1_000, awaitingUser: false, jobsText: null, stepText: null, sig: null })
    expect(row(id).step).toBeUndefined()
  })

  it("a run Orbit observes carries its record's step; one Orbit drives carries its running turn's newest step from its own events", async () => {
    const runRow = (runId: string) => runRows(db, '/home', SOURCES).find((r) => r.id === runId)!
    // Observed: the step its record showed while that turn runs.
    const s = session()
    const id = upsertExternalSession(db, s).id
    const write = new Date(Date.now() - 60_000).toISOString()
    const edit = { tool: { name: 'Edit', summary: 'SessionCard.tsx' }, text: null }
    claude.history.set(s.nativeRef, { turns: [turn({ status: 'in_progress', assistantFinal: null, endedAt: null })], lastActivityAt: write, step: edit })
    const observed = await fileOutsideSession(db, id, deps())
    expect(runRow(observed.id).step).toEqual(edit)

    // Driven by Orbit (no session row: a Codex run it started): read from its events.
    const run = createRun(db, {
      instruction: 'Fix the card', provider: 'codex', model: 'gpt-6.1-terra', effort: null, permissionProfile: 'auto', folder: FOLDER, status: 'running',
    })
    const storedAt = (type: string, role?: string) => eventStoredAt(run.id, type, role)
    // No step yet: only when its turn began, so its card can time it from the start.
    appendEvent(db, run.id, { type: 'turn.started' })
    const begun = storedAt('turn.started')
    expect(runRow(run.id).step).toEqual({ tool: null, text: null, startedAt: begun })
    appendEvent(db, run.id, { type: 'tool.started', name: 'command', summary: 'pnpm\n  test' })
    expect(runRow(run.id).step).toEqual({ tool: { name: 'command', summary: 'pnpm test' }, text: null, startedAt: begun })
    // A child the run moved on from: not this turn's step.
    appendEvent(db, run.id, { type: 'tool.started', name: 'command', summary: 'old', historical: true })
    expect(runRow(run.id).step).toEqual({ tool: { name: 'command', summary: 'pnpm test' }, text: null, startedAt: begun })
    // A subagent's file write, kept for its path: not the run's own step either.
    appendEvent(db, run.id, { type: 'files.written', paths: ['/repo/notes.md'] })
    expect(runRow(run.id).step).toEqual({ tool: { name: 'command', summary: 'pnpm test' }, text: null, startedAt: begun })
    appendEvent(db, run.id, { type: 'message', role: 'assistant', text: 'Tests pass.\nWriting it up.', final: false })
    expect(runRow(run.id).step).toEqual({ tool: null, text: 'Tests pass. Writing it up.', startedAt: begun })
    // A long answer is one short line, cut with an ellipsis, however much of it there is.
    appendEvent(db, run.id, { type: 'message', role: 'assistant', text: 'All green. '.repeat(500), final: false })
    expect(runRow(run.id).step).toEqual({ tool: null, text: textLine('All green. '.repeat(500)), startedAt: begun })
    expect(runRow(run.id).step!.text).toMatch(/^All green\. .{90,}…$/)
    // The turn ended: none.
    appendEvent(db, run.id, { type: 'turn.completed' })
    setRunStatus(db, run.id, 'idle')
    expect(runRow(run.id).step).toBeUndefined()
    // A new message sent and running, before its turn starts: timed from the send, and the turn before's answer never
    // stands in.
    appendEvent(db, run.id, { type: 'message', role: 'user', text: 'And the board?', final: true })
    setRunStatus(db, run.id, 'running')
    // Timed from the send, which began the turn, before and after the turn reports it started.
    const second = storedAt('message', 'user')
    expect(runRow(run.id).step).toEqual({ tool: null, text: null, startedAt: second })
    appendEvent(db, run.id, { type: 'turn.started' })
    appendEvent(db, run.id, { type: 'tool.started', name: 'file change', summary: '/repo/Board.tsx' })
    expect(runRow(run.id).step).toEqual({ tool: { name: 'file change', summary: '/repo/Board.tsx' }, text: null, startedAt: second })
    // A message steered into the running turn, or one replayed from history, leaves its step and start as they were.
    appendEvent(db, run.id, { type: 'message', role: 'user', text: 'Also the group card.', final: true, steer: true })
    expect(runRow(run.id).step).toEqual({ tool: { name: 'file change', summary: '/repo/Board.tsx' }, text: null, startedAt: second })
    appendEvent(db, run.id, { type: 'message', role: 'user', text: 'An older ask.', final: true, historical: true })
    expect(runRow(run.id).step).toEqual({ tool: { name: 'file change', summary: '/repo/Board.tsx' }, text: null, startedAt: second })
    appendEvent(db, run.id, { type: 'tool.started', name: 'command', summary: 'pnpm test' })
    expect(runRow(run.id).step).toEqual({ tool: { name: 'command', summary: 'pnpm test' }, text: null, startedAt: second })
    // The observed run's step is still its record's.
    expect(runRow(observed.id).step).toEqual(edit)
  })

  it("a driven run's step carries its turn's newest thought until it writes text, and never one from the turn before", () => {
    const runRow = (runId: string) => runRows(db, '/home', SOURCES).find((r) => r.id === runId)!
    const run = createRun(db, {
      instruction: 'Fix the card', provider: 'claude', model: 'claude-opus-5-5', effort: null, permissionProfile: 'auto', folder: FOLDER, status: 'running',
    })
    appendEvent(db, run.id, { type: 'turn.started' })
    const begun = eventStoredAt(run.id, 'turn.started')
    // Only thought so far: a step with only that thought, timed from the turn's start.
    appendEvent(db, run.id, { type: 'thought', text: 'Reading the card' })
    expect(runRow(run.id).step).toEqual({ tool: null, text: null, startedAt: begun, thought: 'Reading the card' })
    // The newest thought, and a tool call after it leaves it standing beside the call.
    appendEvent(db, run.id, { type: 'thought', text: 'Checking the layout constraints' })
    appendEvent(db, run.id, { type: 'tool.started', name: 'Edit', summary: 'SessionCard.tsx' })
    expect(runRow(run.id).step).toEqual({ tool: { name: 'Edit', summary: 'SessionCard.tsx' }, text: null, startedAt: begun, thought: 'Checking the layout constraints' })
    // A thought replayed from a child the run moved on from is not this turn's.
    appendEvent(db, run.id, { type: 'thought', text: 'An older thought', historical: true })
    expect(runRow(run.id).step?.thought).toBe('Checking the layout constraints')
    // Text written after it says more: no thought.
    appendEvent(db, run.id, { type: 'message', role: 'assistant', text: 'Edited the card.', final: false })
    expect(runRow(run.id).step).toEqual({ tool: null, text: 'Edited the card.', startedAt: begun })
    // Thinking again after that text shows again.
    appendEvent(db, run.id, { type: 'thought', text: 'Running the tests next' })
    expect(runRow(run.id).step).toEqual({ tool: null, text: 'Edited the card.', startedAt: begun, thought: 'Running the tests next' })
    // The turn ended: no step, its thought included. The next send's turn shows none of the turn before's thought.
    appendEvent(db, run.id, { type: 'turn.completed' })
    setRunStatus(db, run.id, 'idle')
    expect(runRow(run.id).step).toBeUndefined()
    appendEvent(db, run.id, { type: 'message', role: 'user', text: 'And the board?', final: true })
    setRunStatus(db, run.id, 'running')
    expect(runRow(run.id).step).toEqual({ tool: null, text: null, startedAt: eventStoredAt(run.id, 'message', 'user') })
  })

  it("an observed run's step is only ever its record's, never one read from the events imported into it", async () => {
    const runRow = (runId: string) => runRows(db, '/home', SOURCES).find((r) => r.id === runId)!
    const s = session()
    const id = upsertExternalSession(db, s).id
    claude.history.set(s.nativeRef, { turns: [turn({ status: 'in_progress', assistantFinal: null, endedAt: null })], lastActivityAt: new Date(Date.now() - 60_000).toISOString() })
    const observed = await fileOutsideSession(db, id, deps())
    setRunStatus(db, observed.id, 'running')
    // What the watcher imported from its record: an answer, a tool call, all after the turn's start.
    appendEvent(db, observed.id, { type: 'turn.started' })
    appendEvent(db, observed.id, { type: 'tool.started', name: 'Read', summary: 'a.ts' })
    appendEvent(db, observed.id, { type: 'message', role: 'assistant', text: 'Imported from the record.', final: true })
    expect(runRow(observed.id).lastTurn).toBe('in_progress')
    expect(runRow(observed.id).step).toBeUndefined()
  })

  it("a driven run's turn is timed from Chad's send, never jumping back when the CLI reports the turn started", () => {
    const runRow = (runId: string) => runRows(db, '/home', SOURCES).find((r) => r.id === runId)!
    const T0 = Date.parse('2026-12-04T12:00:00.000Z')
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(T0)
      const run = createRun(db, {
        instruction: 'Fix the card', provider: 'codex', model: 'gpt-6.1-terra', effort: null, permissionProfile: 'auto', folder: FOLDER, status: 'running',
      })
      appendEvent(db, run.id, { type: 'message', role: 'user', text: 'Fix the card', final: true })
      expect(runRow(run.id).step?.startedAt).toBe(new Date(T0).toISOString())
      // The CLI took 12 s to start: its turn.started lands late, and the time keeps counting from the send.
      vi.setSystemTime(T0 + 12_000)
      appendEvent(db, run.id, { type: 'turn.started' })
      appendEvent(db, run.id, { type: 'tool.started', name: 'command', summary: 'pnpm test' })
      expect(runRow(run.id).step).toEqual({ tool: { name: 'command', summary: 'pnpm test' }, text: null, startedAt: new Date(T0).toISOString() })
      // A steer mid-turn moves nothing.
      vi.setSystemTime(T0 + 20_000)
      appendEvent(db, run.id, { type: 'message', role: 'user', text: 'Also the group card.', final: true, steer: true })
      expect(runRow(run.id).step?.startedAt).toBe(new Date(T0).toISOString())
      // A turn no send began (a loop's wakeup, say) counts from its own start.
      appendEvent(db, run.id, { type: 'turn.completed' })
      vi.setSystemTime(T0 + 60_000)
      appendEvent(db, run.id, { type: 'turn.started' })
      expect(runRow(run.id).step?.startedAt).toBe(new Date(T0 + 60_000).toISOString())
    } finally {
      vi.useRealTimers()
    }
  })

  it("a driven run's next send shows no step from the turn before, however that turn ended", () => {
    const runRow = (runId: string) => runRows(db, '/home', SOURCES).find((r) => r.id === runId)!
    const drivenRun = () =>
      createRun(db, {
        instruction: 'Fix the card', provider: 'codex', model: 'gpt-6.1-terra', effort: null, permissionProfile: 'auto', folder: FOLDER, status: 'running',
      })
    const send = (runId: string) => {
      appendEvent(db, runId, { type: 'message', role: 'user', text: 'Try again.', final: true })
      // As a continue does (Supervisor), out of a failed or interrupted run as well.
      setRunStatus(db, runId, 'running', { allowTerminal: true })
    }

    // A failed turn: no turn.completed, only run.failed.
    const failed = drivenRun()
    appendEvent(db, failed.id, { type: 'turn.started' })
    appendEvent(db, failed.id, { type: 'tool.started', name: 'command', summary: 'pnpm test' })
    expect(runRow(failed.id).step).toEqual({ tool: { name: 'command', summary: 'pnpm test' }, text: null, startedAt: eventStoredAt(failed.id, 'turn.started') })
    appendEvent(db, failed.id, { type: 'run.failed', message: 'Codex exited' })
    setRunStatus(db, failed.id, 'failed')
    send(failed.id)
    // Timed from the send alone: none of the failed turn's step stands in.
    expect(runRow(failed.id).step).toEqual({ tool: null, text: null, startedAt: eventStoredAt(failed.id, 'message', 'user') })

    // An interrupted turn: no end event at all.
    const interrupted = drivenRun()
    appendEvent(db, interrupted.id, { type: 'turn.started' })
    appendEvent(db, interrupted.id, { type: 'message', role: 'assistant', text: 'Reading the board.', final: false })
    setRunStatus(db, interrupted.id, 'interrupted')
    send(interrupted.id)
    expect(runRow(interrupted.id).step).toEqual({ tool: null, text: null, startedAt: eventStoredAt(interrupted.id, 'message', 'user') })

    // A turn a restart recovered: its answer read back from the record, with no turn end.
    const recovered = drivenRun()
    appendEvent(db, recovered.id, { type: 'turn.started' })
    appendEvent(db, recovered.id, { type: 'message', role: 'assistant', text: 'Done while Orbit was closed.', final: true, recovered: true })
    setRunStatus(db, recovered.id, 'idle')
    send(recovered.id)
    expect(runRow(recovered.id).step).toEqual({ tool: null, text: null, startedAt: eventStoredAt(recovered.id, 'message', 'user') })
    // Its own turn starting and working shows its step, timed from the send that began it.
    appendEvent(db, recovered.id, { type: 'turn.started' })
    appendEvent(db, recovered.id, { type: 'tool.started', name: 'command', summary: 'ls src' })
    expect(runRow(recovered.id).step).toEqual({ tool: { name: 'command', summary: 'ls src' }, text: null, startedAt: eventStoredAt(recovered.id, 'message', 'user') })
  })

  it('a replied outside session keeps its own first message searchable as a run', async () => {
    const s = session({ title: 'Named session', firstMessage: 'set up the zebracorn pipeline' })
    const id = upsertExternalSession(db, s).id
    claude.history.set(s.nativeRef, { turns: [turn({ status: 'completed', assistantFinal: 'ok' })], lastActivityAt: new Date().toISOString() })
    const run = await fileOutsideSession(db, id, deps())
    const row = runRows(db, '/home', SOURCES).find((r) => r.id === run.id)!
    // Its step instruction is the title; the session's message stays for search.
    expect(row.firstMessage).toBe('Named session')
    expect(searchSessions(db, '/home', 'zebracorn pipeline')).toEqual([expect.objectContaining({ id: run.id, kind: 'run', title: 'Named session' })])
  })

  it('a run Orbit observes carries its jobs on its board row; one Orbit drives carries what its own record shows between turns', async () => {
    const s = session()
    const id = upsertExternalSession(db, s).id
    const write = new Date(Date.now() - 60_000).toISOString()
    claude.history.set(s.nativeRef, { turns: [turn({ status: 'completed', assistantFinal: 'ok', endedAt: write })], lastActivityAt: write, jobs: fakeJobs(2) })
    const run = await fileOutsideSession(db, id, deps())
    const runRow = () => runRows(db, '/home', Object.values(REAL_SOURCES)).find((r) => r.id === run.id)!
    expect(runRow().jobs).toHaveLength(2)
    expect(runRow().recordActivityAt).toBe(write)
    // Taken over: the jobs it showed while observed are gone (a takeover waits for them to end).
    expect(markDriven(db, run.id, Date.now())).toBe(true)
    expect(runRow().jobs).toBeUndefined()
    // Read again between Orbit's turns: the jobs its record shows still running.
    setOwnRecord(db, run.id, { lastTurn: 'completed', recordActivityAt: Date.parse(write), jobsText: jobsText(fakeJobs(1)) })
    expect(runRow().jobs).toHaveLength(1)
    expect(runRow().recordActivityAt).toBe(write)
    // None while Orbit runs a turn in it.
    setRunStatus(db, run.id, 'running')
    expect(runRow().jobs).toBeUndefined()
  })

  it('seen is the later of a focus in Claude desktop and an open from Orbit, and never moves back', () => {
    const s = session()
    const id = upsertExternalSession(db, s).id
    const desktop = (lastFocusedAt: number | null) => new Map([[s.nativeRef, { desktopSessionId: 'local_placeholder', lastFocusedAt, awaitingPerson: false, parentRef: null }]])
    expect(row(id).seenAt).toBeNull()
    // A desktop session never focused stays unseen.
    expect(setAppStates(db, 'claude', desktop(null))).toBe(true)
    expect(row(id).seenAt).toBeNull()
    expect(setAppStates(db, 'claude', desktop(1_000))).toBe(true)
    expect(row(id).seenAt).toBe(new Date(1_000).toISOString())
    // The same state again changes nothing, so the board is not told to move.
    expect(setAppStates(db, 'claude', desktop(1_000))).toBe(false)
    markSeen(db, id, 5_000)
    expect(row(id).seenAt).toBe(new Date(5_000).toISOString())
    // An older focus does not move it back.
    expect(setAppStates(db, 'claude', desktop(2_000))).toBe(false)
    expect(row(id).seenAt).toBe(new Date(5_000).toISOString())
  })
})

describe('marking a session done', () => {
  it('records when, clears on undo, and applies only to tracked sessions', () => {
    const id = upsertExternalSession(db, session()).id
    expect(setMarkedDone(db, id, true, 7_000)).toBe(true)
    expect(outsideRows(db, '/Users/placeholder', SOURCES).find((r) => r.id === id)!.markedDoneAt).toBe(new Date(7_000).toISOString())
    expect(setMarkedDone(db, id, false)).toBe(true)
    expect(outsideRows(db, '/Users/placeholder', SOURCES).find((r) => r.id === id)!.markedDoneAt).toBeNull()
    dismissOutsideSession(db, id)
    expect(setMarkedDone(db, id, true)).toBe(false)
  })
})

describe('a card\'s checks', () => {
  const check = (nativeRef: string | null, text: string) =>
    createTodo(db, { text, by: 'for_you', origin: 'session', kind: 'check', source: nativeRef ? { provider: 'claude', nativeRef } : null })

  it('lists the session\'s open checks oldest first; a row with none has no checks key, and another session\'s are not borrowed', () => {
    const a = upsertExternalSession(db, session({ nativeRef: 'sess-a' })).id
    const b = upsertExternalSession(db, session({ nativeRef: 'sess-b' })).id
    const first = check('sess-a', 'After the update, open Harbor on iOS')
    const second = check('sess-a', 'Try the export again')
    check('sess-b', 'Confirm the invoice total')
    createTodo(db, { text: 'A yours task from sess-a', by: 'chad', origin: 'session', source: { provider: 'claude', nativeRef: 'sess-a' } })
    const rows = outsideRows(db, '/Users/placeholder', SOURCES)
    expect(rows.find((r) => r.id === a)!.checks).toEqual([
      { id: first.id, text: 'After the update, open Harbor on iOS' },
      { id: second.id, text: 'Try the export again' },
    ])
    expect(rows.find((r) => r.id === b)!.checks).toHaveLength(1)
  })

  it('leaves the key off a row whose session made none', () => {
    const id = upsertExternalSession(db, session({ nativeRef: 'sess-none' })).id
    expect(outsideRows(db, '/Users/placeholder', SOURCES).find((r) => r.id === id)).not.toHaveProperty('checks')
  })
})
