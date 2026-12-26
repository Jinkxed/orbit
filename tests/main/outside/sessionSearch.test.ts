// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dismissOutsideSession, fileOutsideSession, FIRST_LINE_READ, FIRST_MESSAGE_MAX, runRows, outsideRows } from '../../../src/main/outside/file'
import { PLUGIN_CONTEXT } from '../../../src/shared/orbitContext'
import { fillMessageBatch, indexingMessages, prepareMessageIndex, resumeMessageIndex } from '../../../src/main/store/messageIndex'
import { searchPaletteSessions, searchSessions } from '../../../src/main/outside/sessionSearch'
import type { OutsideSession } from '../../../src/main/outside/sources/types'
import { dbPath } from '../../../src/main/paths'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { openDb, transaction } from '../../../src/main/store/db'
import { fillLargeMessage } from '../../../src/main/store/largeMessages'
import { setTrackedRecord, trackOrbitSession, upsertExternalSession } from '../../../src/main/store/external'
import { appendEvent, createRun, setGeneratedTitle, setNativeRef, setRunExtraFolders, setRunStatus } from '../../../src/main/store/runs'
import { ensureSessionIndex, INDEXED_MESSAGE_CHARS, matchSessions } from '../../../src/main/store/sessionIndex'
import { getSetting, setSetting } from '../../../src/main/store/settings'
import { observeAppTitle, renameInOrbit } from '../../../src/main/store/sessionTitles'
import { RunSupervisor } from '../../../src/main/supervisor'
import { outsideLine, SESSION_HITS_MAX, sessionHit } from '../../../src/shared/outside'
import { recordedMessageText } from '../../../src/shared/search'
import type { OutsideRow, Provider } from '../../../src/shared/types'
import { HOME, boardRun, NOW, outsideSession as session } from './builders'
import { REAL_SOURCES } from './fakeSources'

const SOURCES = Object.values(REAL_SOURCES)

let root: string
let db: DatabaseSync
let claude: FakeAdapter

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-session-search-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  // As at launch: the index knows the home folder its session folders read from.
  ensureSessionIndex(db, HOME)
  claude = new FakeAdapter('claude')
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const add = (over: Partial<OutsideSession> = {}): string => upsertExternalSession(db, session(over)).id
const newRun = (over: Parameters<typeof boardRun>[1] = {}) => boardRun(db, over)
const deps = () => ({ readHistory: (_p: Provider, ref: string) => claude.readHistory(ref) })

const find = (query: string, limit?: number) => searchSessions(db, HOME, query, limit)
const ids = (query: string, limit?: number) => find(query, limit).map((h) => h.id)
/** The index's own rows for a session, for what a trigger did to them. */
const indexed = (kind: 'outside' | 'run', id: string) =>
  db.prepare('SELECT text FROM session_search_index WHERE kind = ? AND ref_id = ?').all(kind, id) as { text: string }[]
/** Rows written by `fn`, the index's and its text index's own tables included. */
const written = (fn: () => void): number => {
  const count = () => (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
  const from = count()
  fn()
  return count() - from
}

it('builds the full text index once on refill and resumes incremental updates', () => {
  for (let i = 0; i < 100; i++) add({ nativeRef: 'sample-' + i, title: 'searchable' })
  let incremental = 0
  db.function('countWrite', () => ++incremental)
  for (const name of ['session_search_fts_ins', 'session_search_fts_del']) {
    const sql = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(name)!.sql as string
    db.exec(`DROP TRIGGER ${name}; ${sql.replace('BEGIN', 'BEGIN SELECT countWrite();')}`)
  }
  const exec = vi.spyOn(db, 'exec')
  ensureSessionIndex(db, '/new-home')
  expect(exec.mock.calls.filter(([sql]) => sql.includes("'rebuild'"))).toHaveLength(1)
  exec.mockRestore()
  expect(matchSessions(db, [['searchable']], 10)).toHaveLength(100)
  expect(incremental).toBe(0)
  add({ nativeRef: 'extra', title: 'searchable' })
  expect(incremental).toBe(1)
  expect(matchSessions(db, [['searchable']], 10)).toHaveLength(101)
})

describe('searchSessions', () => {
  it("a run on OpenRouter's model carries its route, so its hit shows OpenRouter's mark as its card does", () => {
    const run = (model: string, instruction: string) =>
      createRun(db, { instruction, provider: 'codex', model, effort: null, permissionProfile: 'auto', folder: `${HOME}/projects/app` })
    const routed = run('openrouter/auto-code', 'quokkaroute routed ask')
    const plain = run('gpt-6.2-sol', 'quokkaroute plain ask')
    const hits = find('quokkaroute')
    expect(hits.find((h) => h.id === routed.id)?.route).toBe('openrouter')
    expect(hits.find((h) => h.id === plain.id)).not.toHaveProperty('route')
    // The board row reads the same.
    expect(runRows(db, HOME, SOURCES).find((r) => r.id === routed.id)?.route).toBe('openrouter')
  })

  it('finds an outside session by its title, its first message and its folder, in any letter case', () => {
    const login = add({ title: 'Fix the login bug', firstMessage: 'users cannot sign in', folder: `${HOME}/code/app`, lastActivityAt: NOW - 3_000 })
    const untitled = add({ title: null, firstMessage: 'Why does LOGIN redirect twice?', folder: `${HOME}/code/web`, lastActivityAt: NOW - 2_000 })
    const deploy = add({ title: 'Deploy pipeline', firstMessage: 'set up render', folder: `${HOME}/code/login-service`, lastActivityAt: NOW - 1_000 })
    add({ title: 'Pricing page', firstMessage: 'copy edits', folder: `${HOME}/docs`, lastActivityAt: NOW })
    // Both titled matches (the untitled one names itself by its first message), newest first, then the folder-only one.
    expect(ids('login')).toEqual([untitled, login, deploy])
    expect(ids('SIGN IN')).toEqual([login])
    expect(ids('Render')).toEqual([deploy])
  })

  it('needs every word, each anywhere in the session', () => {
    const login = add({ title: 'Fix the login bug', firstMessage: 'users cannot sign in', folder: `${HOME}/code/app` })
    const deploy = add({ title: 'Deploy pipeline', firstMessage: 'set up render', folder: `${HOME}/code/login-service` })
    add({ title: 'Pricing page', firstMessage: 'copy edits', folder: `${HOME}/docs` })
    // One word in the title, the other in the folder.
    expect(ids('login app')).toEqual([login])
    expect(ids('render code')).toEqual([deploy])
    expect(ids('login pricing')).toEqual([])
  })

  it('scopes by exact primary folder before ranking and limiting, including an empty query', () => {
    const folder = `${HOME}/code/app`
    const older = add({ title: 'Older session', firstMessage: 'zebracorn ab', folder: `${folder}/`, lastActivityAt: NOW - 2_000 })
    const newer = add({ title: 'Newer session', firstMessage: 'draft cc', folder, lastActivityAt: NOW - 1_000 })
    const root = add({ title: 'Zebracorn ab in the root', folder: '/', lastActivityAt: NOW })
    add({ title: 'Zebracorn ab in a child', folder: `${folder}/child`, lastActivityAt: NOW })
    add({ title: 'Zebracorn ab in a sibling', folder: `${folder}-next`, lastActivityAt: NOW })
    add({ title: 'Zebracorn ab with a different case', folder: `${HOME}/code/App`, lastActivityAt: NOW })
    add({ title: 'Zebracorn ab with no folder', folder: null, lastActivityAt: NOW })
    const run = newRun({ instruction: 'Zebracorn ab with a secondary folder', folder: `${HOME}/code/other` })
    setRunExtraFolders(db, run.id, [folder])

    const scoped = (query: string, limit?: number, scope = folder) => searchSessions(db, HOME, query, limit, scope).map((h) => h.id)
    expect(scoped('zebracorn', 1)).toEqual([older])
    expect(scoped('zebracorn ab')).toEqual([older])
    expect(scoped('ab')).toEqual([older])
    expect(scoped('')).toEqual([newer, older])
    expect(scoped('', 1)).toEqual([newer])
    expect(scoped('', undefined, '/')).toEqual([root])
  })

  it('a hit is its board row as a result: the same name, folder and activity', () => {
    const named = add({ provider: 'codex', title: 'Listed title', firstMessage: 'zebracorn one', folder: `${HOME}/code/app`, lastActivityAt: NOW - 5_000 })
    const untitled = add({ title: null, firstMessage: `<command-name>/review</command-name>\n<command-args>zebracorn two</command-args>`, folder: '/opt/work', lastActivityAt: NOW - 4_000 })
    const read = add({ title: 'Read session', firstMessage: 'zebracorn three', folder: null, lastActivityAt: NOW - 9_000 })
    setTrackedRecord(db, read, { lastTurn: 'completed', recordActivityAt: NOW - 1_000, awaitingUser: false, jobsText: null, sig: null })
    const run = newRun({ instruction: 'zebracorn four, as a run', folder: HOME })
    appendEvent(db, run.id, { type: 'message', role: 'assistant', text: 'ok', final: true })
    // A run of Orbit's whose session is tracked, its record read later than Orbit's own last event.
    const tracked = newRun({ instruction: 'zebracorn five, tracked' })
    setNativeRef(db, tracked.id, 'orbit-run-ref')
    trackOrbitSession(db, tracked.id)
    db.prepare('UPDATE external_sessions SET record_activity_at = ? WHERE run_id = ?').run(Date.now() + 60_000, tracked.id)
    // Another whose record is older than Orbit's last event but lists a job still running: the record's write counts.
    const working = newRun({ instruction: 'zebracorn six, with a job running' })
    setNativeRef(db, working.id, 'orbit-job-ref')
    trackOrbitSession(db, working.id)
    setRunStatus(db, working.id, 'idle')
    db.prepare('UPDATE external_sessions SET record_activity_at = 1000, background_job_list = ? WHERE run_id = ?').run('[{"id":"job-1"}]', working.id)

    const rows = new Map<string, OutsideRow>([...outsideRows(db, HOME, SOURCES), ...runRows(db, HOME, SOURCES)].map((r) => [r.id, r]))
    const hits = find('zebracorn')
    expect(hits.map((h) => h.id).sort()).toEqual([named, untitled, read, run.id, tracked.id, working.id].sort())
    for (const hit of hits) expect(hit).toEqual(sessionHit(rows.get(hit.id)!))
    const byId = new Map(hits.map((h) => [h.id, h]))
    expect(byId.get(named)).toMatchObject({ kind: 'outside', provider: 'codex', title: 'Listed title', folder: '~/code/app' })
    // An untitled session is named by its first message as one plain line; a folder outside home shows whole.
    expect(byId.get(untitled)).toMatchObject({ title: '/review zebracorn two', folder: '/opt/work' })
    // Its record's newer write is its activity.
    expect(byId.get(read)).toMatchObject({ folder: null, activityAt: new Date(NOW - 1_000).toISOString() })
    expect(byId.get(run.id)).toMatchObject({ kind: 'run', provider: 'claude', title: 'zebracorn four, as a run', folder: '~' })
    expect(Date.parse(byId.get(tracked.id)!.activityAt)).toBeGreaterThan(Date.now())
    expect(byId.get(working.id)!.activityAt).toBe(new Date(1000).toISOString())
  })

  it('sessions whose title holds every word come first; within each, the most recently active first', () => {
    const oldTitled = add({ title: 'Quarterly zebracorn review', firstMessage: 'm', lastActivityAt: NOW - 90_000 })
    const newTitled = add({ title: 'Zebracorn rollout', firstMessage: 'm', lastActivityAt: NOW - 10_000 })
    const newest = add({ title: 'Something else', firstMessage: 'mentions the zebracorn', lastActivityAt: NOW - 1_000 })
    const run = newRun({ instruction: 'A zebracorn run' })
    // The run was just started, so it is the newest of the titled ones.
    expect(ids('zebracorn')).toEqual([run.id, newTitled, oldTitled, newest])
    // One word in the title is not enough: both words must be there to rank as a title match.
    expect(ids('zebracorn mentions')).toEqual([newest])
    expect(ids('zebracorn review')).toEqual([oldTitled])
  })

  it('a folder under home matches as ~/..., and so does its absolute path, pasted', () => {
    const app = add({ title: 'App', firstMessage: 'm', folder: `${HOME}/code/app` })
    const service = add({ title: 'Service', firstMessage: 'm', folder: `${HOME}/code/login-service` })
    const shared = add({ title: 'API', firstMessage: 'GET /users/123 returns 500', folder: '/Users/Shared/api' })
    expect(ids('~/code/app')).toEqual([app])
    expect(ids(`${HOME}/code/login-service`)).toEqual([service])
    // Folders hold letter case; a pasted path need not.
    expect(ids('/users/PLACEHOLDER/code/app')).toEqual([app])
    expect(ids(`${HOME}/c`).sort()).toEqual([app, service].sort())
    // The home folder's own name is no part of a session under it.
    expect(ids('placeholder')).toEqual([])
    // Home alone, with or without the slash Finder and tab completion end it with, is not read as ~: that would be
    // every session under home.
    expect(ids(HOME)).toEqual([])
    expect(ids(`${HOME}/`)).toEqual([])
    expect(ids(`${HOME}/ app`)).toEqual([])
  })

  it("another user's home is not this one: a path under it finds nothing here", () => {
    add({ title: 'App', firstMessage: 'm', folder: `${HOME}/code/app` })
    const shared = add({ title: 'API', firstMessage: 'GET /users/123 returns 500', folder: '/Users/Shared/api' })
    expect(ids('/Users/example/code/app')).toEqual([])
    expect(ids('/opt/code/app')).toEqual([])
    // A path still matches as typed: a folder outside home, and a /users/<x> in a message.
    expect(ids('/Users/Shared/api')).toEqual([shared])
    expect(ids('/users/123')).toEqual([shared])
  })

  it('a session begun with a slash command is found as its card names it, whether or not its record kept the slash', () => {
    const review = add({ title: null, firstMessage: '<command-message>review is running…</command-message>\n<command-name>/review</command-name>\n<command-args>PR 12</command-args>' })
    const compact = add({ title: null, firstMessage: '<command-name>compact</command-name>', lastActivityAt: NOW - 120_000 })
    const plain = add({ title: 'Plain', firstMessage: 'compact the review notes' })
    expect(find('/review')).toEqual([expect.objectContaining({ id: review, title: '/review PR 12' })])
    expect(ids('/review 12')).toEqual([review])
    expect(find('/compact')).toEqual([expect.objectContaining({ id: compact, title: '/compact' })])
    expect(ids('/comp')).toEqual([compact])
    expect(ids('compact').sort()).toEqual([compact, plain].sort())
  })

  it("the tags Claude wraps a slash command in are not the session's words", () => {
    const review = add({ title: null, firstMessage: '<command-message>review is running…</command-message>\n<command-name>/review</command-name>\n<command-args>PR 12</command-args>' })
    const said = add({ title: 'Docs', firstMessage: 'document the command line arguments' })
    for (const word of ['command', 'command-name', 'name>', 'args', 'message', '//']) expect(ids(word).filter((id) => id === review)).toEqual([])
    expect(ids('command')).toEqual([said])
    // The index holds the message with the tags out and the command's name with its one slash.
    expect(indexed('outside', review)).toEqual([{ text: '\n review is running… \n /review \n PR 12 \n~/fixture/outside' }])
  })

  it('the indexed first message reads as the line a card shows, so the view and outsideLine cannot drift apart unnoticed', () => {
    /** What the index holds of a first message, as one line: the text between the name and the folder. */
    const indexedLine = (firstMessage: string): string => {
      const { text } = indexed('outside', add({ title: null, firstMessage, folder: null }))[0]!
      return text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n')).replace(/\s+/g, ' ').trim()
    }
    // The very line a card shows.
    for (const message of [
      'Fix the login bug\n\nSteps:\n  1. open the page\t2. sign in',
      '<command-name>/review</command-name>\n<command-args>PR 12</command-args>',
      '<command-name>compact</command-name>',
      '<command-name>/plan</command-name>\nthen the rest',
      '<command-name>simplify</command-name><command-args>the diff</command-args> and tests',
      'A <b>bold</b> ask with /a/path and a // comment',
    ]) {
      expect(indexedLine(message)).toBe(outsideLine(message))
    }
    // A card leaves a command's status message out once it has the name; the index keeps it, in the record's order.
    const withMessage = '<command-message>review is running…</command-message>\n<command-name>/review</command-name>\n<command-args>PR 12</command-args>'
    expect(outsideLine(withMessage)).toBe('/review PR 12')
    expect(indexedLine(withMessage)).toBe('review is running… /review PR 12')
    const echoed = '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>'
    expect(outsideLine(echoed)).toBe('/clear')
    expect(indexedLine(echoed)).toBe('/clear clear')
    // A card only reads the tags at the start of a message; the index takes them out wherever they are written.
    expect(outsideLine('Fix <div> rendering in <command-args>')).toBe('Fix <div> rendering in <command-args>')
    expect(indexedLine('Fix <div> rendering in <command-args>')).toBe('Fix <div> rendering in')
  })

  it('a session in a git worktree is found by the worktree folder it works in', () => {
    const wt = add({ title: 'Spike', firstMessage: 'try it', folder: `${HOME}/code/app/.claude/worktrees/feat-x/src` })
    add({ title: 'Main checkout', firstMessage: 'm', folder: `${HOME}/code/app` })
    expect(outsideRows(db, HOME, SOURCES).find((r) => r.id === wt)!.worktree).toEqual({ name: 'feat-x', path: '~/code/app/.claude/worktrees/feat-x' })
    expect(ids('feat-x')).toEqual([wt])
    expect(ids('~/code/app/.claude/worktrees/feat-x')).toEqual([wt])
  })

  it('reads the whole first message, not the line a card shows, up to 16,000 characters', () => {
    const long = add({ title: 'Long prompt', firstMessage: `${'x'.repeat(600)}\nzebracorn ${'y'.repeat(15_000)} quokkafish ${'z'.repeat(1_000)} narwhalbat` })
    expect(ids('zebracorn')).toEqual([long])
    expect(ids('quokkafish')).toEqual([long])
    // Past the indexed length.
    expect(ids('narwhalbat')).toEqual([])
    // The view cannot take the number as a parameter: every place it cuts a message says the one constant.
    expect(INDEXED_MESSAGE_CHARS).toBe(16_000)
    const view = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'session_search_rows'").get() as { sql: string }).sql
    expect([...view.matchAll(/substr\([^()]*(?:\([^()]*\))?[^()]*, 1, (\d+)\)/g)].map((m) => Number(m[1]))).toEqual([
      INDEXED_MESSAGE_CHARS,
      INDEXED_MESSAGE_CHARS,
      INDEXED_MESSAGE_CHARS,
    ])
    expect(view.match(/16000/g)).toHaveLength(3)
  })

  it('shows at most 20 sessions, the best first, and fewer when asked', () => {
    const made: string[] = []
    for (let i = 0; i < SESSION_HITS_MAX + 5; i++) made.push(add({ title: `Capped zebracorn ${i}`, firstMessage: 'm', lastActivityAt: NOW - i * 1_000 }))
    expect(SESSION_HITS_MAX).toBe(20)
    expect(ids('zebracorn')).toEqual(made.slice(0, 20))
    expect(ids('zebracorn', 2)).toEqual(made.slice(0, 2))
    // A longer query narrows to one past the cap.
    expect(ids('zebracorn 24')).toEqual([made[24]])
  })

  it('a word that matches every session costs one small row each: only the start of a message a card could show, and only where it names the session', () => {
    const pasted = add({ title: null, firstMessage: `zebracorn ${'log line\n'.repeat(40_000)}` })
    const titled = add({ title: 'Titled zebracorn', firstMessage: `zebracorn ${'x'.repeat(40_000)}` })
    const run = newRun({ instruction: `zebracorn ${'y'.repeat(40_000)}` })
    const named = newRun({ instruction: `zebracorn ${'z'.repeat(40_000)}` })
    setGeneratedTitle(db, named.id, 'Generated title')
    // Room for the tags and whitespace a line drops, and far short of what the index holds.
    expect(FIRST_LINE_READ).toBeGreaterThanOrEqual(FIRST_MESSAGE_MAX * 2)
    expect(FIRST_LINE_READ).toBeLessThan(INDEXED_MESSAGE_CHARS / 4)
    const matches = new Map(matchSessions(db, [['zebracorn']], FIRST_LINE_READ).map((m) => [m.id, m]))
    expect([...matches.keys()].sort()).toEqual([pasted, titled, run.id, named.id].sort())
    // An untitled session and a run with no title of its own are named by their first message.
    expect(matches.get(pasted)!.message).toHaveLength(FIRST_LINE_READ)
    expect(matches.get(run.id)!.message).toHaveLength(FIRST_LINE_READ)
    expect(matches.get(titled)!.message).toBeNull()
    expect(matches.get(named.id)!.message).toBeNull()
    // And each result is still named as its card is.
    const hits = new Map(find('zebracorn').map((h) => [h.id, h.title]))
    const pastedRow = outsideRows(db, HOME, SOURCES).find((r) => r.id === pasted)!
    // The card's line is the cut one, not the whole message.
    expect(pastedRow.firstMessage.endsWith('…')).toBe(true)
    expect(hits.get(pasted)).toBe(pastedRow.firstMessage)
    expect(hits.get(run.id)).toBe(runRows(db, HOME, SOURCES).find((r) => r.id === run.id)!.title)
    // A slash command's tags and a long run of blank lines ahead of the text still leave the whole line.
    const padded = add({ title: null, firstMessage: `<command-name>/review</command-name>\n<command-args>quokkafish</command-args>${'\n'.repeat(900)}${'word '.repeat(400)}` })
    const paddedRow = outsideRows(db, HOME, SOURCES).find((r) => r.id === padded)!
    expect(paddedRow.firstMessage.startsWith('/review quokkafish word word')).toBe(true)
    expect(paddedRow.firstMessage.endsWith('…')).toBe(true)
    expect(find('quokkafish')[0]!.title).toBe(paddedRow.firstMessage)
  })

  it('a word shorter than three characters matches too: every word as a substring', () => {
    const go = add({ title: 'Go live', firstMessage: 'm', folder: `${HOME}/x` })
    const hiring = add({ title: 'Hiring plan', firstMessage: 'm', folder: `${HOME}/y` })
    const run = newRun({ instruction: 'Ship v2 on Friday', folder: `${HOME}/z` })
    expect(ids('go')).toEqual([go])
    expect(ids('GO li')).toEqual([go])
    expect(ids('v2')).toEqual([run.id])
    expect(ids('v2 friday')).toEqual([run.id])
    expect(ids('v2 monday')).toEqual([])
    // ~/ as typed is every session under home.
    expect(ids('~/').sort()).toEqual([go, hiring, run.id].sort())
    expect(ids('qq')).toEqual([])
  })

  it('keeps literal substring and ASCII case rules when a longer word narrows a short query', () => {
    const named = add({ title: 'Go 100% CAFÉ', folder: `${HOME}/ui`, lastActivityAt: NOW - 1_000 })
    const body = add({ title: 'Other', firstMessage: 'go 100% CAFÉ', folder: `${HOME}/ui`, lastActivityAt: NOW })
    add({ title: 'Go 100x CAFÉ', folder: '/elsewhere' })
    expect(ids('go 100 %')).toEqual([named, body])
    expect(ids('go 100 café')).toEqual([])
    expect(ids(`go 100 ${HOME}/ui`)).toEqual([body, named])
  })

  it('letter case folds in any script for a word of three characters or more', () => {
    const cafe = add({ title: 'CAFÉ menu redesign', firstMessage: 'm' })
    const greek = add({ title: 'Οδός Αθηνάς', firstMessage: 'm' })
    expect(ids('café')).toEqual([cafe])
    expect(ids('Café MENU')).toEqual([cafe])
    expect(ids('ΟΔΌΣ')).toEqual([greek])
    // Both title matches rank as title matches whatever case was typed.
    const body = add({ title: 'Other', firstMessage: 'the café menu again', lastActivityAt: NOW })
    expect(ids('CAFÉ')).toEqual([cafe, body])
  })

  it('a session whose card a run already holds shows once, as the run', () => {
    // Listed by the watcher before its next scan drops it: the run Orbit started has the same provider session.
    const s = session({ title: 'Twice-listed zebracorn', firstMessage: 'm' })
    const id = upsertExternalSession(db, s).id
    expect(ids('zebracorn')).toEqual([id])
    const run = newRun({ provider: 'codex', instruction: 'Twice-listed zebracorn run' })
    setNativeRef(db, run.id, 'codex-thread-1')
    db.prepare("UPDATE external_sessions SET provider = 'codex', native_ref = 'codex-thread-1' WHERE id = ?").run(id)
    expect(outsideRows(db, HOME, SOURCES).map((r) => r.id)).toEqual([id])
    expect(find('zebracorn')).toEqual([expect.objectContaining({ id: run.id, kind: 'run' })])
  })

  it('a blank query matches nothing, and search syntax, wildcards and markup are plain text', () => {
    const odd = add({ title: 'a.*b <i>x</i> 50%_off "quoted" (beta) AND gamma*', firstMessage: 'm' })
    add({ title: 'Plain title', firstMessage: 'plain message' })
    expect(ids('   ')).toEqual([])
    for (const q of ['"', 'a"b"c', '(', 'foo AND', 'NOT bar', 'x*', '^abc', 'a:b', 'col:val OR', "it's", '-', '\\', 'OR', '"a" OR "b"']) {
      expect(() => find(q)).not.toThrow()
    }
    expect(ids('.*')).toEqual([odd])
    expect(ids('<i>')).toEqual([odd])
    expect(ids('"quoted"')).toEqual([odd])
    expect(ids('AND gamma*')).toEqual([odd])
    expect(ids('%_')).toEqual([odd])
    expect(ids('%')).toEqual([odd])
    expect(ids('_')).toEqual([odd])
  })
})

describe('the session index follows tracked sessions', () => {
  it('a listed session is found at once, and by its new title, first message and folder only once they change', () => {
    const s = session({ title: 'Old zebracorn title', firstMessage: 'old quokkafish message', folder: `${HOME}/old-narwhalbat` })
    const id = upsertExternalSession(db, s).id
    expect(ids('zebracorn')).toEqual([id])
    upsertExternalSession(db, { ...s, title: 'New axolotl title' })
    expect(ids('zebracorn')).toEqual([])
    expect(ids('axolotl')).toEqual([id])
    upsertExternalSession(db, { ...s, title: 'New axolotl title', firstMessage: 'new pangolin message' })
    expect(ids('quokkafish')).toEqual([])
    expect(ids('pangolin')).toEqual([id])
    upsertExternalSession(db, { ...s, title: 'New axolotl title', firstMessage: 'new pangolin message', folder: `${HOME}/new-capybara` })
    expect(ids('narwhalbat')).toEqual([])
    expect(ids('~/new-capybara')).toEqual([id])
    expect(indexed('outside', id)).toHaveLength(1)
  })

  it('a rescan that changes nothing searched writes nothing to the index', () => {
    const s = session({ title: 'Stable zebracorn', firstMessage: 'm' })
    const id = upsertExternalSession(db, s).id
    const before = indexed('outside', id)
    // The watcher rewrites the same title, first message and folder on every scan; only activity moved: one row, the session's.
    expect(written(() => upsertExternalSession(db, { ...s, lastActivityAt: NOW }))).toBe(1)
    expect(indexed('outside', id)).toEqual(before)
    // The newer activity still reaches the hit: it is read from the session, not the index.
    expect(find('zebracorn')[0]!.activityAt).toBe(new Date(NOW).toISOString())
    // A changed title is the session's row and its index row replaced.
    expect(written(() => upsertExternalSession(db, { ...s, title: 'Moved zebracorn', lastActivityAt: NOW }))).toBeGreaterThan(1)
    expect(indexed('outside', id)).toEqual([{ text: 'Moved zebracorn\nm\n~/fixture/outside' }])
  })

  it("a session's own name replaces its listed title in search: renamed, renamed again, or first read from its app", () => {
    const s = session({ title: 'Listed zebracorn', firstMessage: 'm' })
    const id = upsertExternalSession(db, s).id
    expect(renameInOrbit(db, 'claude', s.nativeRef, 'Renamed quokkafish')).toBe(true)
    expect(ids('quokkafish')).toEqual([id])
    expect(find('quokkafish')[0]!.title).toBe('Renamed quokkafish')
    // The listed title is no longer what the session is called.
    expect(ids('zebracorn')).toEqual([])
    renameInOrbit(db, 'claude', s.nativeRef, 'Renamed narwhalbat')
    expect(ids('quokkafish')).toEqual([])
    expect(ids('narwhalbat')).toEqual([id])
    // A title first read from its app names another session too.
    const other = session({ title: 'Listed pangolin', firstMessage: 'm' })
    const otherId = upsertExternalSession(db, other).id
    observeAppTitle(db, 'claude', other.nativeRef, 'App axolotl', true)
    expect(ids('axolotl')).toEqual([otherId])
    expect(ids('pangolin')).toEqual([])
    expect(indexed('outside', id)).toHaveLength(1)
  })

  it('a session dismissed, or dropped by the watcher, is no longer a session hit', async () => {
    const dismissed = add({ title: 'Dismissed zebracorn', firstMessage: 'm' })
    const dropped = session({ title: 'Dropped zebracorn', firstMessage: 'm' })
    const droppedId = upsertExternalSession(db, dropped).id
    const kept = add({ title: 'Kept zebracorn', firstMessage: 'm' })
    expect(ids('zebracorn').sort()).toEqual([dismissed, droppedId, kept].sort())

    dismissOutsideSession(db, dismissed)
    expect(ids('zebracorn').sort()).toEqual([droppedId, kept].sort())
    // As the watcher drops a session a run of Orbit's turned out to hold.
    db.prepare("DELETE FROM external_sessions WHERE provider = ? AND native_ref = ? AND state = 'new'").run(dropped.provider, dropped.nativeRef)
    expect(ids('zebracorn')).toEqual([kept])
    expect(db.prepare("SELECT count(*) AS n FROM session_search_index WHERE kind = 'outside'").get()).toEqual({ n: 1 })
  })

  it('a session continued in Orbit is found as its run, still by its own first message', async () => {
    const s = session({ title: 'Named session', firstMessage: 'set up the zebracorn pipeline', folder: `${HOME}/code/pipeline` })
    const id = upsertExternalSession(db, s).id
    const run = await fileOutsideSession(db, id, deps())
    expect(find('zebracorn')).toEqual([expect.objectContaining({ id: run.id, kind: 'run', title: 'Named session', folder: '~/code/pipeline' })])
    expect(ids('named session')).toEqual([run.id])
    expect(indexed('outside', id)).toEqual([])
    expect(indexed('run', run.id)).toHaveLength(1)
  })

  it('a run is found by its instruction, its generated title, its folder and its own name', () => {
    const run = newRun({ instruction: 'Please refactor the billing module so the zebracorn invoices reconcile', folder: `${HOME}/code/billing-narwhalbat` })
    expect(ids('zebracorn')).toEqual([run.id])
    expect(ids('~/code/billing-narwhalbat')).toEqual([run.id])
    setGeneratedTitle(db, run.id, 'Billing quokkafish refactor')
    expect(find('quokkafish')).toEqual([expect.objectContaining({ id: run.id, kind: 'run', title: 'Billing quokkafish refactor' })])
    // Its instruction stays searchable under the generated title.
    expect(ids('reconcile')).toEqual([run.id])
    // Once it has a native ref it can be renamed, and its name is its title.
    setNativeRef(db, run.id, 'orbit-run-ref')
    renameInOrbit(db, 'claude', 'orbit-run-ref', 'Renamed axolotl')
    expect(find('axolotl')).toEqual([expect.objectContaining({ id: run.id, title: 'Renamed axolotl' })])
    expect(ids('quokkafish')).toEqual([])
    expect(indexed('run', run.id)).toHaveLength(1)
  })

  it('a session named before its run had its native ref is found by that name once the run has the ref', () => {
    const run = newRun({ instruction: 'Placeholder instruction that runs well past the title cut: zebracorn' })
    renameInOrbit(db, 'claude', 'late-ref', 'Named pangolin')
    expect(ids('pangolin')).toEqual([])
    setNativeRef(db, run.id, 'late-ref')
    expect(find('pangolin')).toEqual([expect.objectContaining({ id: run.id, title: 'Named pangolin' })])
  })

  it('a search matches in the text index first, then reads only the rows it matched, in one statement', () => {
    add({ title: 'Zebracorn', firstMessage: 'm' })
    newRun({ instruction: 'Zebracorn run' })
    // The statements the search really runs, as it prepares them.
    const prepared: string[] = []
    const prepare = db.prepare.bind(db)
    db.prepare = (sql: string) => {
      prepared.push(sql)
      return prepare(sql)
    }
    expect(find('zebracorn planning-probe')).toEqual([])
    expect(find('zebracorn')).toHaveLength(2)
    db.prepare = prepare
    const matched = [...new Set(prepared.filter((sql) => sql.includes('session_search_fts MATCH')))]
    expect(matched).toHaveLength(1)
    const steps = (db.prepare(`EXPLAIN QUERY PLAN ${matched[0]}`).all('"zebracorn"') as { detail: string }[]).map((r) => r.detail)
    expect(steps[0]).toMatch(/^SCAN f VIRTUAL TABLE INDEX 0:M1$/)
    expect(steps[1]).toBe('SEARCH s USING INTEGER PRIMARY KEY (rowid=?)')
    // Every table after that is reached through a key.
    expect(steps.join('\n')).not.toMatch(/\bSCAN (?!f VIRTUAL)/)
  })

  it('a trigger finds one session through its key, not a scan of every session', () => {
    const plan = (sql: string, ...params: string[]) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail).join('\n')
    const one = plan("SELECT * FROM session_search_rows WHERE kind = 'outside' AND ref_id = 'x'")
    expect(one).toMatch(/SEARCH es USING INDEX sqlite_autoindex_external_sessions_1 \(id=\?\)/)
    expect(one).toMatch(/SEARCH r USING INDEX sqlite_autoindex_runs_1 \(id=\?\)/)
    expect(one).not.toMatch(/\bSCAN\b/)
    const byTitle = plan("SELECT * FROM session_search_rows WHERE kind = 'outside' AND ref_id = (SELECT id FROM external_sessions WHERE provider = 'claude' AND native_ref = 'n')")
    expect(byTitle).toMatch(/SEARCH es USING INDEX sqlite_autoindex_external_sessions_1 \(id=\?\)/)
    expect(plan("DELETE FROM session_search_index WHERE kind = 'outside' AND ref_id = 'x'")).toMatch(/USING (COVERING )?INDEX/)
  })
})

describe('ensureSessionIndex', () => {
  /** A marker row only a refill would remove. */
  const mark = () => db.prepare("INSERT INTO session_search_index (kind, ref_id, text) VALUES ('outside', 'marker', 'left alone by this launch')").run()
  const marked = () => indexed('outside', 'marker').length === 1
  const reopen = () => {
    db.close()
    db = openDb(dbPath())
    ensureSessionIndex(db, HOME)
  }

  it('a database whose index was filled from another definition, or from none, is refilled once; the next launch does nothing', () => {
    const outside = add({ title: 'Listed zebracorn', firstMessage: 'm' })
    const run = newRun({ instruction: 'Zebracorn run' })
    const both = [outside, run.id].sort()

    // Filled from the current definition: a launch reads and writes nothing.
    mark()
    expect(written(() => ensureSessionIndex(db, HOME))).toBe(0)
    expect(marked()).toBe(true)

    // Filled from another definition (the view changed since): refilled, and the definition it now holds is the view's.
    setSetting(db, 'search.sessionRows', 'CREATE VIEW session_search_rows AS SELECT an_older_definition')
    ensureSessionIndex(db, HOME)
    expect(marked()).toBe(false)
    expect(ids('zebracorn').sort()).toEqual(both)
    expect(getSetting(db, 'search.sessionRows')).toBe(
      (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'session_search_rows'").get() as { sql: string }).sql,
    )
    mark()
    expect(written(() => ensureSessionIndex(db, HOME))).toBe(0)
    expect(marked()).toBe(true)

    // Filled from none (never filled): the same, once.
    db.prepare("DELETE FROM settings WHERE key = 'search.sessionRows'").run()
    ensureSessionIndex(db, HOME)
    expect(marked()).toBe(false)
    expect(ids('zebracorn').sort()).toEqual(both)
    expect(written(() => ensureSessionIndex(db, HOME))).toBe(0)
  })

  it('a database from before sessions were indexed gains them when it is next opened', () => {
    const named = session({ title: null, firstMessage: 'untitled quokkafish ask', folder: '/opt/work' })
    const namedId = upsertExternalSession(db, named).id
    renameInOrbit(db, named.provider, named.nativeRef, 'Renamed narwhalbat')
    const listed = add({ title: 'Listed zebracorn', firstMessage: 'find the regression', folder: `${HOME}/code/app`, lastActivityAt: 300 })
    const gone = add({ title: 'Dismissed zebracorn', firstMessage: 'm' })
    dismissOutsideSession(db, gone)
    const run = newRun({ instruction: 'Ship the axolotl importer', folder: `${HOME}/code/importer` })
    // As that Orbit left it: sessions and runs in their tables, no session index and nothing recorded of one.
    db.exec('DROP TABLE session_search_fts')
    db.exec('DROP TABLE session_search_index')
    db.prepare("DELETE FROM settings WHERE key LIKE 'search.%'").run()
    db.close()

    db = openDb(dbPath())
    // The schema alone indexes nothing that was already there: without the launch hook the sessions are not found.
    expect(ids('zebracorn')).toEqual([])
    ensureSessionIndex(db, HOME)
    expect(find('zebracorn')).toEqual([
      { id: listed, kind: 'outside', provider: 'claude', title: 'Listed zebracorn', folder: '~/code/app', activityAt: new Date(300).toISOString() },
    ])
    expect(ids('~/code/app')).toEqual([listed])
    expect(find('narwhalbat')).toEqual([expect.objectContaining({ id: namedId, title: 'Renamed narwhalbat', folder: '/opt/work' })])
    expect(ids('quokkafish')).toEqual([namedId])
    expect(find('axolotl')).toEqual([expect.objectContaining({ id: run.id, kind: 'run', title: 'Ship the axolotl importer', folder: '~/code/importer' })])

    // The next launch finds it filled and leaves it alone, and the triggers keep it current from here.
    mark()
    reopen()
    expect(marked()).toBe(true)
    upsertExternalSession(db, { ...named, title: 'Listed capybara' })
    renameInOrbit(db, named.provider, named.nativeRef, 'Renamed pangolin')
    expect(ids('pangolin')).toEqual([namedId])
    expect(ids('narwhalbat')).toEqual([])
  })

  it('session folders follow the home folder: a launch under another home refills the index', () => {
    const id = add({ title: 'T', firstMessage: 'm', folder: `${HOME}/code/app` })
    expect(ids('~/code/app')).toEqual([id])
    expect(ids('placeholder')).toEqual([])
    ensureSessionIndex(db, '/Users/someone-else')
    expect(searchSessions(db, '/Users/someone-else', `${HOME}/code/app`).map((h) => h.folder)).toEqual([`${HOME}/code/app`])
    expect(searchSessions(db, '/Users/someone-else', 'placeholder').map((h) => h.id)).toEqual([id])
    expect(searchSessions(db, '/Users/someone-else', '~/code/app')).toEqual([])
  })

  it('a trigger whose body changed since a database was made is replaced when it is next opened', () => {
    const s = session({ title: 'Listed zebracorn', firstMessage: 'm' })
    const id = upsertExternalSession(db, s).id
    const sqlOf = (name: string) => (db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(name) as { sql: string }).sql
    const current = sqlOf('session_search_outside_upd')
    // An earlier body that did not follow the title.
    db.exec(`DROP TRIGGER session_search_outside_upd;
      CREATE TRIGGER session_search_outside_upd AFTER UPDATE OF state ON external_sessions BEGIN
        DELETE FROM session_search_index WHERE kind = 'outside' AND ref_id = old.id;
      END;`)
    upsertExternalSession(db, { ...s, title: 'Retitled quokkafish' })
    expect(ids('quokkafish')).toEqual([])
    reopen()
    expect(sqlOf('session_search_outside_upd')).toBe(current)
    upsertExternalSession(db, { ...s, title: 'Retitled narwhalbat' })
    expect(ids('narwhalbat')).toEqual([id])
  })
})

describe('desktop conversation search', () => {
  const palette = (query: string, folder?: string) => searchPaletteSessions(db, HOME, query, folder)
  const say = (id: string, text: string, role: 'assistant' | 'user' = 'assistant') =>
    appendEvent(db, id, { type: 'message', role, text, final: true })

  it('hands a large committed prompt to the adapter with zero synchronous posting writes', async () => {
    const codex = new FakeAdapter('codex')
    const supervisor = new RunSupervisor(db, { codex, claude, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
    const { id } = createRun(db, { provider: 'codex', model: 'fixture-model', permissionProfile: 'auto', effort: null,
      instruction: 'Sample', folder: root, status: 'idle', nativeRef: 'fixture-run' })
    const text = 'abc '.repeat(64 * 1024) + ' syntheticneedle'
    const send = codex.send.bind(codex)
    const handoff = vi.spyOn(codex, 'send').mockImplementation(async (...args) => {
      await send(...args)
      expect(codex.callsOf('send')[0]?.text).toBe(text)
      expect(db.prepare('SELECT next, segment FROM large_messages').all()).toEqual([{ next: 0, segment: 0 }])
      expect(db.prepare('SELECT count(*) AS n FROM message_search_fts').get()?.n).toBe(0)
      expect(db.prepare('SELECT count(*) AS n FROM large_message_fts').get()?.n).toBe(0)
      expect(await palette('syntheticneedle', root)).toMatchObject([{ id, message: { role: 'user' } }])
    })
    await supervisor.continueRun(id, { text, images: [] })
    expect(handoff).toHaveBeenCalledTimes(1)
  })

  it('finds the same scoped message before indexing, after restart, and through interrupted chunk writes', async () => {
    const own = newRun({ folder: '/catalog' }).id
    say(own, 'Older Strasse long-crossingmarker tailneedle xy')
    say(newRun({ folder: '/catalog/sub' }).id, 'Strasse long-crossingmarker tailneedle xy ' + 'a'.repeat(50_000))
    // The second term crosses a segment boundary; the last term lives several segments later.
    const text = 'a'.repeat(16_375) + ' long-crossingmarker ' + 'a'.repeat(50_000) + ' ſtrasse tailneedle xy'
    say(own, text, 'user')
    const [job] = db.prepare('SELECT id, next, segment FROM large_messages ORDER BY id DESC LIMIT 1').all()
    expect(job).toMatchObject({ next: 0, segment: 0 })
    expect(db.prepare('SELECT count(*) AS n FROM large_message_fts').get()?.n).toBe(0)
    const query = 'Strasse long-crossingmarker tailneedle xy'
    const expected = await palette(query, '/catalog/')
    expect(expected).toMatchObject([{ id: own, message: { role: 'user' } }])
    expect(await palette(query, '/elsewhere')).toEqual([])
    db.exec(`DROP TRIGGER large_message_search_pending_move;
      DROP INDEX idx_large_messages_folder_pending;
      ALTER TABLE large_messages DROP COLUMN pending_folder`)
    db.close()
    db = openDb(dbPath())
    expect(db.prepare('SELECT pending_folder FROM large_messages ORDER BY id').all())
      .toEqual([{ pending_folder: '/catalog/sub' }, { pending_folder: '/catalog' }])
    expect(await palette(query, '/catalog')).toEqual(expected)
    const load = (id: number) => JSON.parse(String(db.prepare('SELECT payload FROM events WHERE rowid = ?').get(id)?.payload)).text as string
    expect(fillLargeMessage(db, load)).toBe(true)
    expect(db.prepare('SELECT count(*) AS n FROM large_message_fts').get()?.n).toBe(1)
    const loading = palette(query, '/catalog')
    for (let tick = 0; fillLargeMessage(db, load); tick++) expect(tick).toBeLessThan(12)
    expect(await loading).toEqual(expected)
    expect(await palette(query, '/catalog')).toEqual(expected)
    expect(db.prepare('SELECT next, segment FROM large_messages WHERE id = ?').get(Number(job!.id))).toEqual({ next: null, segment: 5 })
    expect(await palette(query)).toHaveLength(2)
    db.prepare("UPDATE runs SET folder = '/moved' WHERE id = ?").run(own)
    expect(await palette(query, '/catalog')).toEqual([])
    expect(await palette(query, '/moved')).toMatchObject([{ id: own, message: { role: 'user' } }])
  })

  it('serves a hidden-window backlog without exposing private, rolled-back or deleted content', async () => {
    const id = newRun({ folder: '/catalog' }).id
    const text = 'x'.repeat(24_000) + ' authoredneedle'
    const tick = () => new Promise<void>(resolve => setImmediate(resolve))
    let visible = false
    const resume = resumeMessageIndex(db, () => visible)
    expect(() => transaction(db, () => {
      say(id, 'abortedneedle ' + text, 'user')
      throw new Error('rollback fixture')
    })).toThrow('rollback fixture')
    appendEvent(db, id, {
      type: 'message', role: 'user', final: true, text: text + '\n' + PLUGIN_CONTEXT + '\nprivateneedle',
      composerRequest: text,
    })
    await tick()
    expect(db.prepare('SELECT next FROM large_messages').all()).toEqual([{ next: 0 }])
    expect(await palette('authoredneedle', '/catalog')).toMatchObject([{ id }])
    expect(await palette('privateneedle')).toEqual([])
    expect(await palette('abortedneedle')).toEqual([])
    visible = true
    resume()
    resume()
    await tick()
    visible = false
    await tick()
    expect(db.prepare('SELECT segment FROM large_messages').all()).toEqual([{ segment: 1 }])
    expect(await palette('authoredneedle', '/catalog')).toMatchObject([{ id }])
    db.prepare('DELETE FROM events WHERE run_id = ?').run(id)
    say(id, 'replacementneedle', 'user')
    expect(await palette('authoredneedle')).toEqual([])
    expect(await palette('privateneedle')).toEqual([])
    expect(await palette('replacementneedle')).toMatchObject([{ id }])
    expect(db.prepare('SELECT rowid FROM large_message_fts').all()).toEqual([])
    visible = true
    say(id, 'x'.repeat(16_000) + ' wakeneedle', 'user')
    await tick()
    expect(db.prepare('SELECT next FROM large_messages').all()).toEqual([{ next: null }])
    visible = false
    await tick()
  })

  it('rechecks folder membership and cancellation after yielding during a pending scan', async () => {
    const id = newRun({ folder: '/catalog' }).id
    say(id, 'abc '.repeat(32 * 1024) + ' farawayneedle')
    const running = palette('farawayneedle', '/catalog')
    setImmediate(() => db.prepare("UPDATE runs SET folder = '/moved' WHERE id = ?").run(id))
    expect(await running).toEqual([])
    expect(await palette('farawayneedle', '/moved')).toMatchObject([{ id }])
    const abort = new AbortController()
    const stopped = searchPaletteSessions(db, HOME, 'farawayneedle', '/moved', abort.signal)
    setImmediate(() => abort.abort())
    expect(await stopped).toEqual([])
  })

  it('ranks titles first, returns the newest matching excerpt once per run and leaves agent searches alone', async () => {
    const title = newRun({ instruction: 'Copper press' })
    const body = newRun()
    say(body.id, 'An older copper press')
    say(body.id, 'The PRESS uses copper plates.', 'user')
    say(body.id, 'A newer press')
    expect(await palette('copp press')).toMatchObject([
      { id: title.id }, { id: body.id, message: { role: 'user', snippet: 'The PRESS uses copper plates.' } },
    ])
    expect(ids('copp press')).toEqual([title.id])
    say(title.id, 'Copper press with a flywheel')
    expect((await palette('copper press')).map(hit => hit.id)).toEqual([title.id, body.id])
    expect((await palette('copper press'))[0]?.message?.snippet).toBe('Copper press with a flywheel')
  })

  function observeReads() {
    type Read = { sql: string; args: SQLInputValue[]; visits: number }
    const calls: Read[] = []
    let cursors = 0
    const prepare = db.prepare.bind(db)
    const spy = vi.spyOn(db, 'prepare').mockImplementation(sql => {
      const statement = prepare(sql)
      if (!/^(SELECT|WITH)/.test(sql)) return statement
      type Row = Record<string, SQLOutputValue>
      const positional: {
        all(...args: SQLInputValue[]): Row[]
        get(...args: SQLInputValue[]): Row | undefined
        iterate(...args: SQLInputValue[]): NodeJS.Iterator<Row>
      } = statement
      const all = positional.all.bind(statement)
      const get = positional.get.bind(statement)
      const iterate = positional.iterate.bind(statement)
      vi.spyOn(positional, 'all').mockImplementation((...args) => {
        const found = all(...args)
        calls.push({ sql, args, visits: found.length })
        return found
      })
      vi.spyOn(positional, 'get').mockImplementation((...args) => {
        const found = get(...args)
        calls.push({ sql, args, visits: Number(!!found) })
        return found
      })
      vi.spyOn(positional, 'iterate').mockImplementation(function* (...args) {
        const call = { sql, args, visits: 0 }
        calls.push(call)
        cursors++
        try {
          for (const row of iterate(...args)) {
            call.visits++
            yield row
          }
          return undefined
        } finally {
          cursors--
        }
      })
      return statement
    })
    const plan = ({ sql, args }: Read) => prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail).join('\n')
    return { calls, plan, openCursors: () => cursors, restore: () => spy.mockRestore() }
  }

  // Add synthetic history in a single transaction, with the same payload, scope and posting layout as appendEvent.
  function bulkMessages(run: string, count: number, text: string) {
    const event = { type: 'message', role: 'assistant', text, final: true } as const
    db.exec('BEGIN')
    db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < ?)
      INSERT INTO events(run_id, seq, type, payload, at)
      SELECT ?2, i + (SELECT max(seq) FROM events WHERE run_id = ?2), 'message', ?3, 0 FROM n`)
      .run(count, run, JSON.stringify(event))
    db.prepare(`INSERT INTO message_search_fts(rowid, text, scope)
      SELECT e.rowid, ?2, 'r' || m.key || 'r' FROM events e JOIN message_search_runs m ON m.run_id = e.run_id
      WHERE e.run_id = ?1 AND e.rowid > m.last_id`).run(run, recordedMessageText(event))
    db.prepare('UPDATE message_search_runs SET last_id = (SELECT max(rowid) FROM events) WHERE run_id = ?').run(run)
    db.exec('COMMIT')
  }

  it('rejects an absent indexed term with one posting probe even in a large folder', async () => {
    for (let i = 0; i < 300; i++) say(newRun({ folder: '/catalog' }).id, 'Ordinary message')
    const reads = observeReads()
    try {
      expect(await palette('unrecordedterm', '/catalog')).toEqual([])
      expect(reads.calls.filter(call => call.sql.includes('message_search_fts'))).toHaveLength(1)
      expect(reads.calls.filter(call => call.sql.includes('SELECT payload FROM events'))).toHaveLength(0)
    } finally { reads.restore() }
  })

  it('keeps inline and large posting misses bounded with unrelated indexed and pending large messages', async () => {
    transaction(db, () => {
      for (let i = 0; i < 1000; i++) say(newRun({ folder: '/catalog' }).id, 'Ordinary message')
    })
    const outside = newRun({ folder: '/catalog/sub' }).id
    const text = 'indexedneedle ' + 'xyz '.repeat(64 * 1024)
    say(outside, text)
    let slices = 0
    while (fillLargeMessage(db, () => text)) slices++
    expect(slices).toBe(17)
    say(outside, 'pendingneedle ' + 'abc '.repeat(2400))
    const reads = observeReads()
    try {
      for (const word of ['absentneedle', 'indexedneedle', 'pendingneedle']) {
        const start = reads.calls.length
        expect(await palette(word, '/catalog/')).toEqual([])
        const calls = reads.calls.slice(start)
        expect(calls.filter(call => /FROM message_search_fts/.test(call.sql))).toHaveLength(1)
        expect(calls.filter(call => /FROM large_message_fts/.test(call.sql))).toHaveLength(1)
        expect(calls.filter(call => call.sql.includes('SELECT payload FROM events'))).toHaveLength(0)
        const pending = calls.filter(call => call.sql.includes('pending_folder'))
        expect(pending).toHaveLength(1)
        expect(reads.plan(pending[0]!)).toContain('idx_large_messages_folder_pending')
        expect(pending[0]?.visits).toBe(0)
      }
      // The pending fallback follows an exact folder move before any new postings are written.
      db.prepare("UPDATE runs SET folder = '/catalog//' WHERE id = ?").run(outside)
      expect(await palette('pendingneedle', '/catalog/sub')).toEqual([])
      expect(await palette('pendingneedle', '/catalog')).toMatchObject([{ id: outside }])
      expect(await palette('indexedneedle', '/catalog')).toMatchObject([{ id: outside }])
    } finally { reads.restore() }
  })

  it('intersects an exact folder and a run inside SQLite before admitting message candidates', async () => {
    const inside = newRun({ folder: '/narrow//' }).id
    const outside = newRun({ folder: '/narrow/sub' }).id
    say(inside, 'Pangolin xy old')
    say(inside, 'Pangolin xy newest')
    say(inside, 'Pangolin without the short word')
    say(outside, 'Pangolin xy elsewhere')
    say(newRun({ folder: '/empty' }).id, 'Unrelated reply')
    const reads = observeReads()
    const take = async (folder: string) => {
      const start = reads.calls.length
      const hits = await palette('pangolin xy', folder)
      const work = reads.calls.slice(start).filter(call => /message_search|SELECT payload FROM events/.test(call.sql))
      return { hits, work }
    }
    try {
      const base = await take('/narrow/')
      expect(base.hits).toMatchObject([{ id: inside, message: { snippet: 'Pangolin xy newest' } }])
      expect(base.work.map(call => call.visits)).toEqual([1, 2, 1, 1])
      expect(reads.plan(base.work[0]!)).toMatch(/SEARCH message_search_runs USING INDEX idx_message_search_folder \(folder=\? AND last_id<\?\)/)
      expect(reads.plan(base.work[1]!)).toMatch(/VIRTUAL TABLE INDEX \d+:M\d+<>/)
      expect(base.work[1]!.args[0]).toMatch(/^scope : "r\d+r" AND text : /)

      bulkMessages(outside, 50_000, 'Pangolin xy elsewhere')
      expect(await take('/narrow/')).toEqual(base)
      const empty = await take('/empty')
      expect(empty.hits).toEqual([])
      expect(empty.work.map(call => call.visits)).toEqual([1, 0])
      expect((await take('/missing')).work.map(call => call.visits)).toEqual([0])

      // An empty primary folder stays out of a scoped search, but still contributes globally.
      db.prepare("UPDATE runs SET folder = NULL WHERE id = ?").run(outside)
      expect((await take('/narrow')).hits).toEqual(base.hits)
      expect((await palette('pangolin xy')).map(hit => hit.id).sort()).toEqual([inside, outside].sort())
      const global = reads.calls.find(call => call.sql.includes('CROSS JOIN events'))!
      expect(reads.plan(global)).toMatch(/VIRTUAL TABLE INDEX \d+:M\d+</)
      expect(reads.plan(global)).toMatch(/SEARCH e USING INTEGER PRIMARY KEY/)
      expect(global.args[0]).toMatch(/^text : /)

      // A move changes membership without touching the posting lists or the backfill cursor.
      db.prepare("UPDATE runs SET folder = '/moved/' WHERE id = ?").run(inside)
      expect((await take('/narrow')).hits).toEqual([])
      expect((await take('/moved//')).hits).toEqual(base.hits.map(hit => ({ ...hit, folder: '/moved/' })))
    } finally {
      reads.restore()
    }
  })

  it('selects the newest distinct scoped postings and ranks them with the normal activity tie-break', async () => {
    const folder = '/shared'
    const inScope = Array.from({ length: 28 }, () => newRun({ folder }).id)
    const elsewhere = newRun({ folder: folder + '/sub' }).id
    for (const [i, run] of inScope.entries()) say(run, `Sparrow xy ${i}`)
    for (const run of inScope.slice(0, 7)) say(run, 'Sparrow with no short word')
    for (const run of inScope.slice(7, 10)) say(run, 'Sparrow xy latest')
    say(elsewhere, 'Sparrow xy out of scope')
    db.prepare("UPDATE runs SET last_event_at = ?").run(NOW)

    const latest = new Map<string, string>()
    for (const row of db.prepare(`SELECT e.run_id, e.payload FROM events e JOIN runs r ON r.id = e.run_id
      WHERE r.folder = ? ORDER BY e.rowid DESC`).iterate(folder)) {
      const event = JSON.parse(String(row.payload))
      const run = String(row.run_id)
      if (!latest.has(run) && event.text.includes('Sparrow') && event.text.includes('xy')) latest.set(run, event.text)
      if (latest.size === SESSION_HITS_MAX) break
    }
    const expected = [...latest].sort(([a], [b]) => a.localeCompare(b))
    const found = await palette('sparrow xy', folder)
    expect(found.map(hit => [hit.id, hit.message?.snippet])).toEqual(expected)
  })

  it('stops a mixed scoped message search at one slice and closes its cursor before yielding', async () => {
    const id = newRun({ folder: '/narrow' }).id
    say(id, 'Pangolin xy')
    bulkMessages(id, 300, 'Pangolin only')
    const reads = observeReads()
    try {
      const controller = new AbortController()
      // Keep the search independent of metadata, so the first yield is inside the run's posting walk.
      const pending = searchPaletteSessions(db, HOME, 'pangolin xy', '/narrow', controller.signal)
      const work = () => reads.calls.filter(call => call.sql.startsWith('SELECT rowid AS id FROM message_search_fts'))
      expect(work().map(call => call.visits)).toEqual([256])
      expect(reads.openCursors()).toBe(0)
      controller.abort()
      expect(await pending).toEqual([])
      expect(work().map(call => call.visits)).toEqual([256])
      expect((await palette('pangolin xy', '/narrow'))[0]?.message?.snippet).toBe('Pangolin xy')
    } finally {
      reads.restore()
    }
  })

  it('seeks to excerpts for surviving titles even with 30,000 unrelated messages per run', async () => {
    const title = newRun({ instruction: 'Copper xy press' }).id
    const blank = newRun({ instruction: 'Copper xy blank' }).id
    say(title, 'Copper xy first')
    say(title, 'Copper last without the short word')
    say(title, 'Copper xy latest')
    say(blank, 'Unrelated on the second titled run')
    const newer = Array.from({ length: SESSION_HITS_MAX }, () => newRun().id)
    const bump = () => { for (const run of newer) say(run, 'Copper xy newer') }
    bump()
    const reads = observeReads()
    const check = async (folder?: string) => {
      const start = reads.calls.length
      const found = await palette('copper xy', folder)
      expect(found).toHaveLength(SESSION_HITS_MAX)
      expect(found.slice(0, 2).map(hit => hit.id).sort()).toEqual([title, blank].sort())
      expect(found.find(hit => hit.id === title)?.message?.snippet).toBe('Copper xy latest')
      expect(found.find(hit => hit.id === blank)?.message).toBeUndefined()
      return reads.calls.slice(start).filter(call => call.sql.includes('FROM message_search_fts'))
    }
    try {
      const initial = await check()
      expect(initial).toHaveLength(3)
      expect(initial[0]!.visits).toBe(SESSION_HITS_MAX)
      bulkMessages(title, 30_000, 'Later unrelated reply')
      bulkMessages(blank, 30_000, 'Later unrelated reply')
      bump()
      const grown = await check()
      expect(grown).toHaveLength(3)
      const completion = (work: typeof grown) => work.slice(1).map(call => call.visits).sort()
      expect(completion(grown)).toEqual([0, 1])
      expect(completion(grown)).toEqual(completion(initial))
      expect(reads.plan(grown[1]!)).toMatch(/VIRTUAL TABLE INDEX \d+:M\d+<>/)
      expect(reads.plan(grown[1]!)).not.toMatch(/CORRELATED|SCAN e/)

      const start = reads.calls.length
      const indexed = await palette('copper')
      expect(indexed).toHaveLength(SESSION_HITS_MAX)
      expect(indexed.find(hit => hit.id === title)?.message?.snippet).toBe('Copper xy latest')
      expect(reads.calls.slice(start).filter(call => call.sql.startsWith('SELECT payload FROM events'))).toHaveLength(SESSION_HITS_MAX - 1)

      // The wider folder can traverse the same postings in scope; the final ranking
      // and choice of excerpt agree with the global walk.
      expect(await palette('copper xy', HOME + '/projects/app')).toEqual(await palette('copper xy'))
    } finally {
      reads.restore()
    }
  })

  // Isolate the query plans so the SQL and sort spies release each large result set between cases.
  it.each(['e', 'exam', 'exam xy', HOME + '/projects/app'])('pages title candidates and ranks the same top 20 as an exhaustive search for %s', async query => {
    const broad = (first: number, last: number) => db.prepare(`WITH RECURSIVE n(i) AS (VALUES(?1) UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
      INSERT INTO runs(id, instruction, title, status, provider, folder, started_at, last_event_at)
      SELECT 'fixture-' || i, 'examine xy', CASE WHEN i % 3 = 0 THEN 'examine xy' ELSE 'other xy' END, 'idle',
        'claude', CASE WHEN i % 2 = 0 THEN ?3 ELSE '/another' END, i % 7, i % 7 FROM n`).run(first, last, HOME + '/projects/app')
    broad(1, 1000)
    const hidden = session({ title: 'examine xy', folder: HOME + '/projects/app' })
    dismissOutsideSession(db, upsertExternalSession(db, hidden).id)
    const reads = observeReads()
    using sorts = vi.spyOn(Array.prototype, 'sort')
    const rankSizes = (from: number) => sorts.mock.contexts.slice(from)
      .flatMap(list => Array.isArray(list) && list[0]?.row?.kind ? [list.length] : [])
    try {
      for (const size of [1_000, 20_000]) {
        if (size === 20_000) broad(1001, 20_000)
        for (const folder of [undefined, HOME + '/projects/app/']) {
          const controller = new AbortController()
          const start = reads.calls.length
          const beforeRank = sorts.mock.contexts.length
          const pages = () => reads.calls.slice(start).filter(call => /ORDER BY (id|rowid) LIMIT/.test(call.sql))
          const pending = searchPaletteSessions(db, HOME, query, folder, controller.signal)
          expect(pages()).toHaveLength(1)
          expect(pages()[0]!.visits).toBe(128)
          expect(reads.plan(pages()[0]!)).toMatch(/VIRTUAL TABLE INDEX \d+:M\d+><|SEARCH session_search_index USING INTEGER PRIMARY KEY/)
          controller.abort()
          expect(await pending).toEqual([])
          expect(pages()).toHaveLength(1)
          expect(rankSizes(beforeRank)).toHaveLength(1)
          const catalog = reads.calls.length
          const beforeComplete = sorts.mock.contexts.length
          const found = await palette(query, folder)
          expect(Math.max(...rankSizes(beforeComplete))).toBeLessThanOrEqual(128 + SESSION_HITS_MAX)
          expect(found).toEqual(searchSessions(db, HOME, query, SESSION_HITS_MAX, folder))
          const visits = reads.calls.slice(catalog).filter(call => /ORDER BY (id|rowid) LIMIT/.test(call.sql)).reduce((n, call) => n + call.visits, 0)
          expect(visits).toBe(query === HOME + '/projects/app' ? size / 2 : size)
        }
      }
    } finally {
      reads.restore()
    }
  })

  it('rebuilds a legacy posting index in place, honoring folder moves while the event backfill is partial', async () => {
    const { id } = newRun({ folder: '/before' })
    const insert = db.prepare("INSERT INTO events(run_id,seq,type,payload,at) VALUES(?,?,'message',?,?)")
    const message = (text: string) => JSON.stringify({ type: 'message', role: 'assistant', text, final: true })
    for (let i = 1; i <= 257; i++) insert.run(id, i, message(i === 1 ? 'Pangolin xy oldest' : 'Filler'), i)
    db.exec(`DROP TABLE message_search_fts;
      CREATE VIRTUAL TABLE message_search_fts USING fts5(text, content='', contentless_delete=1, tokenize='trigram');
      INSERT INTO message_search_fts (rowid, text) SELECT min(rowid), 'Pangolin xy oldest' FROM events;`)
    setSetting(db, 'search.messagesThrough', '0')
    db.close()
    db = openDb(dbPath())

    expect(indexingMessages(db, 'pangolin')).toBe(true)
    say(id, 'Pangolin xy newest')
    fillMessageBatch(db)
    db.prepare("UPDATE runs SET folder = '/after/' WHERE id = ?").run(id)
    expect(await palette('pangolin xy', '/before')).toEqual([])
    expect(await palette('pangolin xy', '/after//')).toMatchObject([{ id, message: { snippet: 'Pangolin xy newest' } }])
    expect(await palette('oldest', '/after')).toEqual([])
    while (fillMessageBatch(db)) { /* Finish the remaining old rows. */ }
    expect(indexingMessages(db, 'pangolin')).toBe(false)
    expect(await palette('oldest', '/after')).toMatchObject([{ id, message: { snippet: 'Pangolin xy oldest' } }])
    expect(await palette('oldest', '/before')).toEqual([])
  })

  it('matches literal and short terms within one message, without indexing injected context', async () => {
    const { id } = newRun()
    say(id, 'word '.repeat(5000) + 'Try x "wild*card" instead.')
    say(id, 'No other option.<orbit_context>secretphrase</orbit_context>', 'user')
    expect((await palette('x "wild*card"'))[0]?.message?.snippet).toMatch(/Try x "wild\*card" instead\.$/)
    expect(await palette('wild*card no')).toEqual([])
    appendEvent(db, id, { type: 'message', role: 'user', final: true, requiresFreshInputs: true,
      text: 'Check the design.\n\n' + PLUGIN_CONTEXT + 'secretphrase' })
    expect(await palette('secretphrase')).toEqual([])
    expect((await palette('design'))[0]?.message?.snippet).toBe('Check the design.')
    expect((await palette('other'))[0]?.message?.snippet).toBe('No other option.')
    expect(await palette('xy')).toEqual([])
    say(id, 'Cobalt ' + 'other '.repeat(30) + 'Zircon')
    expect((await palette('cobalt zircon'))[0]?.message?.remaining).toEqual(['zircon'])
  })

  it('limits after exact folder filtering and reads just the newest matching payload per displayed run', async () => {
    const { id } = newRun({ folder: '/one' })
    for (let i = 0; i < 30; i++) say(id, 'Pangolin ' + i)
    for (let i = 0; i < 22; i++) say(newRun({ folder: '/one/sub' }).id, 'Pangolin')
    const prepare = db.prepare.bind(db)
    let bodies = 0
    vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql)
      if (sql.startsWith('SELECT payload FROM events WHERE rowid')) {
        const get = statement.get.bind(statement)
        vi.spyOn(statement, 'get').mockImplementation((...args) => { bodies++; return get(...args) })
      }
      return statement
    })
    expect(await palette('pangolin', '/one/')).toMatchObject([{ id, message: { snippet: 'Pangolin 29' } }])
    expect(bodies).toBe(1)
    expect(await palette('pangolin')).toHaveLength(SESSION_HITS_MAX)
    expect(bodies).toBe(1 + SESSION_HITS_MAX)
    for (let i = 0; i < SESSION_HITS_MAX; i++) newRun({ instruction: 'Pangolin ' + i })
    expect((await palette('pangolin')).every(hit => hit.title.startsWith('Pangolin'))).toBe(true)
    expect(bodies).toBe(1 + SESSION_HITS_MAX)
  })

  it('uses the original instruction even if a plugin prompt quotes the reference banner', async () => {
    const instruction = 'Explain this banner.\n' + PLUGIN_CONTEXT + 'Check the flywheel.'
    const { id } = newRun({ instruction })
    appendEvent(db, id, { type: 'message', role: 'user', final: true, requiresFreshInputs: true,
      text: instruction + '\n\n' + PLUGIN_CONTEXT + 'privatefixture' })
    expect((await palette('flywheel'))[0]?.message?.snippet).toContain('Check the flywheel.')
    expect(await palette('privatefixture')).toEqual([])
  })

  it('yields between batches and stops checking candidates when a newer search takes over', async () => {
    const { id } = newRun()
    say(id, 'Copper XY')
    for (let i = 0; i < 300; i++) say(id, 'Copper')
    const controller = new AbortController()
    const pending = searchPaletteSessions(db, HOME, 'copper xy', undefined, controller.signal)
    controller.abort()
    expect(await pending).toEqual([])
    expect(await palette('copper xy')).toMatchObject([{ id, message: { snippet: 'Copper XY' } }])
  })

  it('pauses a backfill while hidden, resumes newest first and writes nothing once caught up', async () => {
    const { id } = newRun()
    const insert = db.prepare("INSERT INTO events(run_id,seq,type,payload,at) VALUES(?,?,'message',?,?)")
    for (let i = 1; i <= 257; i++) {
      insert.run(id, i, JSON.stringify({ type: 'message', role: 'assistant', text: 'legacy' + i + '.', final: true }), i)
    }
    prepareMessageIndex(db)
    say(id, 'Recovered after launch')
    expect(await palette('recovered')).toHaveLength(1)
    let visible = false
    const resume = resumeMessageIndex(db, () => visible)
    const tick = () => new Promise<void>(resolve => setImmediate(resolve))
    resume()
    await tick()
    expect(getSetting(db, 'search.messagesThrough')).toBe('258')
    visible = true
    resume()
    resume()
    await tick()
    visible = false
    await tick()
    expect(await palette('legacy257.')).toHaveLength(1)
    expect(await palette('legacy1.')).toHaveLength(0)
    say(id, 'Brand new')
    expect(await palette('brand new')).toHaveLength(1)
    visible = true
    resumeMessageIndex(db, () => visible)()
    await tick()
    expect(await palette('legacy1.')).toHaveLength(1)
    expect(written(() => fillMessageBatch(db))).toBe(0)
  })
})
