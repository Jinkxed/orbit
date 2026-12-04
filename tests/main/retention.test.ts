// @vitest-environment node
import { chmodSync, existsSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { saveAttachments, savedId } from '../../src/main/attachments'
import { applyBatch } from '../../src/main/foryou/ops'
import { attachmentsDir, dbPath } from '../../src/main/paths'
import { pruneDatabase, RETENTION_MS, runRetention, sweepAttachments } from '../../src/main/retention'
import { ATTACHMENT_REFS_SINCE_KEY, attachmentRefsAmong, getOrSetAttachmentRefsSince, noteAttachmentRefs } from '../../src/main/store/attachmentRefs'
import { addRecordUsage, costsBySession } from '../../src/main/store/costs'
import { openDb } from '../../src/main/store/db'
import { consumeInput, pendingInputs, queueInput } from '../../src/main/store/followups'
import { appendEvent, createStepAndRun } from '../../src/main/store/runs'
import { getSetting } from '../../src/main/store/settings'
import { scanCandidates, scansOf, setScan } from '../../src/main/store/scans'
import { recordTickets, ticketsForSession } from '../../src/main/store/tickets'
import { ATTACHMENTS_FOLDER, fileLine } from '../../src/shared/attachments'
import type { Provider } from '../../src/shared/types'

const DAY = 24 * 3_600_000
/** A whole second, so a file's mtime set to the window's edge reads back exactly. */
const NOW = Date.parse('2026-12-03T12:00:00.000Z')
/** The window's edge: what is exactly this old stays, anything older goes. */
const EDGE = NOW - RETENTION_MS
const now = () => NOW
/** When the record of named attachments began in these tests: long before any file they save, unless a test says otherwise. */
const BEGAN = EDGE - 365 * DAY

let root: string
let db: DatabaseSync

beforeEach(() => {
  // A space in the path, as in "Application Support".
  root = mkdtempSync(join(tmpdir(), 'orbit retention-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  getOrSetAttachmentRefsSince(db, BEGAN)
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  // A case that took the folder's permissions away gives them back, so it can be removed.
  if (existsSync(join(root, ATTACHMENTS_FOLDER)) && statSync(join(root, ATTACHMENTS_FOLDER)).isDirectory()) chmodSync(join(root, ATTACHMENTS_FOLDER), 0o700)
  rmSync(root, { recursive: true, force: true })
})

/** Every row of a table, in the order stored: what "untouched" is compared by. */
const rows = (table: string) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
const row = (table: string, id: string) => db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Record<string, unknown>

const SECRET = 'Refactored the billing export; the customer is Initech'
const INPUT_SESSION = '00000000-0000-4000-8000-0000000000aa'
/** A turn ending as the queue stores one. */
const turnEnding = (turnKey: string) => ({
  provider: 'claude' as const,
  native_ref: INPUT_SESSION,
  turn_key: turnKey,
  session_title: 'Billing export',
  folder: '/work/billing',
  goal_id: null,
  final_text: SECRET,
  app_summary: JSON.stringify({ category: 'completed' }),
  wrap_up: 'Wrapped up',
})

/** Queues one turn ending, consumed at `consumedAt` when given, and returns its id. */
function input(id: string, over: { consumedAt?: number; queuedAt?: number; turnKey?: string } = {}): string {
  expect(queueInput(db, turnEnding(over.turnKey ?? `key-${id}`), id, over.queuedAt ?? NOW - 200 * DAY)).toBe(true)
  if (over.consumedAt !== undefined) consumeInput(db, id, over.consumedAt)
  return id
}

/** An outside session's row, last listed at `listedAt` (and its record last written at `recordAt`). */
function session(nativeRef: string, listedAt: number, over: { state?: 'new' | 'filed' | 'dismissed'; recordAt?: number | null; provider?: Provider; runId?: string } = {}): void {
  db.prepare(
    `INSERT INTO external_sessions (id, provider, native_ref, folder, title, first_message, last_activity_at, state, run_id, record_activity_at, created_at)
     VALUES (?, ?, ?, '/work', 'A session', 'First words', ?, ?, ?, ?, 0)`,
  ).run(`es-${nativeRef}`, over.provider ?? 'claude', nativeRef, listedAt, over.state ?? 'new', over.runId ?? null, over.recordAt ?? null)
}

/** A run of its own session, last heard from at `lastEventAt`. */
function run(nativeRef: string, lastEventAt: number | null, provider: Provider = 'claude'): string {
  const id = createStepAndRun(db, { goalId: null, instruction: 'do it', action: null, provider, model: 'm', effort: null, permissionProfile: 'auto', folder: root }).id
  db.prepare('UPDATE runs SET native_ref = ?, last_event_at = ?, started_at = ? WHERE id = ?').run(nativeRef, lastEventAt, lastEventAt, id)
  return id
}

/** Marks a session's record read for tickets, at one path, at `at`: longer ago than the window unless a test says otherwise. */
const scan = (nativeRef: string, path = `/records/${nativeRef}.jsonl`, provider: Provider = 'claude', at = EDGE - DAY): void =>
  setScan(db, 'ticket_scans', provider, nativeRef, path, 1234, at)
const scannedRefs = () => (db.prepare('SELECT DISTINCT native_ref FROM ticket_scans ORDER BY native_ref').all() as { native_ref: string }[]).map((r) => r.native_ref)

let files = 0
/** A saved attachment's name: a uuid and its type's extension, as saveAttachments names one. */
const savedName = (ext = 'png') => `00000000-0000-4000-8000-${String(++files).padStart(12, '0')}${ext ? `.${ext}` : ''}`
/** Writes a file into the attachments folder, last modified at `mtime`, and returns its path. */
function saved(mtime: number, name = savedName(), bytes = `bytes of ${name}`): string {
  mkdirSync(attachmentsDir(), { recursive: true, mode: 0o700 })
  const path = join(attachmentsDir(), name)
  writeFileSync(path, bytes)
  utimesSync(path, new Date(mtime), new Date(mtime))
  return path
}
const OLD = EDGE - 30 * DAY
/** A file's bytes and mtime: what "untouched" is compared by. */
const fileState = (path: string) => ({ bytes: readFileSync(path).toString('base64'), mtimeMs: statSync(path).mtimeMs })

describe('consumed task input text', () => {
  it("clears the answer's text, the app's summary and its wrap-up of an input consumed before the window, and keeps the rest of its row", () => {
    const id = input('gone', { consumedAt: EDGE - 1 })
    const before = row('todo_inputs', id)
    expect([before['final_text'], before['app_summary'], before['wrap_up']]).toEqual([SECRET, JSON.stringify({ category: 'completed' }), 'Wrapped up'])
    expect(pruneDatabase(db, EDGE)).toEqual({ taskInputTexts: 1, ticketScans: 0, usageScans: 0 })
    expect(row('todo_inputs', id)).toEqual({ ...before, final_text: '', app_summary: null, wrap_up: null })
    // Nothing left to clear: counted once.
    expect(pruneDatabase(db, EDGE)).toEqual({ taskInputTexts: 0, ticketScans: 0, usageScans: 0 })
  })

  it('clears a summary or a wrap-up left on a row whose text is already empty', () => {
    const id = input('half', { consumedAt: EDGE - 1 })
    db.prepare("UPDATE todo_inputs SET final_text = '', app_summary = NULL WHERE id = ?").run(id)
    expect(pruneDatabase(db, EDGE)).toEqual({ taskInputTexts: 1, ticketScans: 0, usageScans: 0 })
    expect(row('todo_inputs', id)['wrap_up']).toBeNull()
  })

  it('leaves an input consumed within the window, one consumed exactly at its edge, and one never consumed, however old', () => {
    input('recent', { consumedAt: NOW - DAY })
    input('edge', { consumedAt: EDGE })
    input('waiting', { queuedAt: NOW - 400 * DAY })
    const before = rows('todo_inputs')
    expect(pruneDatabase(db, EDGE)).toEqual({ taskInputTexts: 0, ticketScans: 0, usageScans: 0 })
    expect(rows('todo_inputs')).toEqual(before)
  })

  it('keeps what the readers of a consumed input need: its identity for a todo taken from it, and its turn for the queue', () => {
    const id = input('source', { consumedAt: EDGE - DAY, turnKey: 'turn-1' })
    input('waiting')
    pruneDatabase(db, EDGE)
    // A suggestion accepted long after its batch still names the session and turn its todo came from.
    applyBatch(db, [{ op: { op: 'add', text: 'Send the export', due: null, from: id, goal: null }, disposition: 'apply' }], { fromChad: false, batchId: 'b' })
    expect(db.prepare('SELECT source_provider, source_ref, source_turn FROM todos').all()).toEqual([
      { source_provider: 'claude', source_ref: INPUT_SESSION, source_turn: 'turn-1' },
    ])
    // The same turn read again is not queued twice: the row still holds its place.
    expect(queueInput(db, turnEnding('turn-1'), 'again', NOW)).toBe(false)
    // A cleared input is consumed, so no batch ever sends its empty text.
    expect(pendingInputs(db, 10).map((i) => [i.id, i.final_text])).toEqual([['waiting', SECRET]])
  })
})

describe('ticket scans no pass reads any more', () => {
  it('removes the scans of a session that is gone and of a dismissed one, last read before the window, whenever the session was last active', () => {
    session('dismissed-long-ago', EDGE - 300 * DAY, { state: 'dismissed' })
    // Still used outside Orbit: its activity keeps moving, and no pass reads it either.
    session('dismissed-and-busy', NOW - DAY, { state: 'dismissed', recordAt: NOW })
    for (const ref of ['dismissed-long-ago', 'dismissed-and-busy', 'gone']) scan(ref)
    // A session's subagent records and its empty-path mark go with it.
    scan('dismissed-long-ago', '/records/dismissed-long-ago/subagents/agent-1.jsonl')
    scan('gone', '')
    // Dismissed sessions are never candidates, before or after.
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([])
    expect(pruneDatabase(db, EDGE)).toEqual({ taskInputTexts: 0, ticketScans: 5, usageScans: 0 })
    expect(rows('ticket_scans')).toEqual([])
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([])
  })

  it('judges a session by its newest read: its scans stay together inside the window and go together past it', () => {
    session('dismissed', EDGE - 300 * DAY, { state: 'dismissed' })
    const at = (ref: string, name: string, when: number) => scan(ref, `/records/${ref}/${name}.jsonl`, 'claude', when)
    // One path read lately keeps the old one beside it.
    at('dismissed', 'own', NOW - DAY)
    at('dismissed', 'agent-1', EDGE - 200 * DAY)
    // A path marked to be read again (0) follows its session's last read.
    at('gone-read-lately', 'own', NOW - DAY)
    at('gone-read-lately', 'agent-1', 0)
    // Read exactly at the edge: still inside.
    at('gone-at-the-edge', 'own', EDGE)
    at('gone-at-the-edge', 'agent-1', EDGE - 1)
    const kept = rows('ticket_scans')
    at('gone-long-ago', 'own', EDGE - 1)
    at('gone-long-ago', 'agent-1', EDGE - 200 * DAY)
    at('gone-long-ago', 'agent-2', 0)
    expect(pruneDatabase(db, EDGE)).toEqual({ taskInputTexts: 0, ticketScans: 3, usageScans: 0 })
    expect(rows('ticket_scans')).toEqual(kept)
  })

  it('keeps the place of a session the watcher dropped and lists again within the window', () => {
    scan('dropped', '/records/dropped.jsonl', 'claude', NOW - DAY)
    expect(pruneDatabase(db, EDGE)).toEqual({ taskInputTexts: 0, ticketScans: 0, usageScans: 0 })
    // Listed again, not written since: nothing to read, and it reads on from where it was.
    session('dropped', NOW - 2 * DAY)
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([])
    expect(scansOf(db, 'ticket_scans', 'claude', 'dropped')).toEqual([{ path: '/records/dropped.jsonl', scannedTo: 1234, scannedAt: NOW - DAY }])
  })

  it('leaves the scans of every session that exists and is not dismissed, however long idle', () => {
    const longAgo = EDGE - 300 * DAY
    session('tracked-long-idle', longAgo)
    run('run-long-idle', longAgo)
    session('filed-long-idle', longAgo, { state: 'filed', runId: run('filed-long-idle', longAgo) })
    // Dismissed, but a run holds the same session: the run is read.
    session('dismissed-with-a-run', longAgo, { state: 'dismissed' })
    run('dismissed-with-a-run', longAgo)
    // The same id under another provider is another session.
    session('shared-ref', longAgo, { provider: 'codex' })
    scan('shared-ref', '/records/shared-ref.jsonl', 'codex')
    const kept = ['dismissed-with-a-run', 'filed-long-idle', 'run-long-idle', 'shared-ref', 'tracked-long-idle']
    for (const ref of kept) if (ref !== 'shared-ref') scan(ref)
    const before = rows('ticket_scans')
    scan('shared-ref', '/records/shared-ref.jsonl', 'claude')
    expect(pruneDatabase(db, EDGE)).toEqual({ taskInputTexts: 0, ticketScans: 1, usageScans: 0 })
    expect(scannedRefs()).toEqual(kept)
    expect(rows('ticket_scans')).toEqual(before)
  })

  it('never makes a long idle session a candidate again: its scans stay, so the next watcher pass reads nothing', () => {
    const idleSince = EDGE - 100 * DAY
    session('idle-tracked', idleSince)
    run('idle-run', idleSince)
    for (const ref of ['idle-tracked', 'idle-run']) scan(ref)
    const before = rows('ticket_scans')
    // Read since they last moved: neither is due.
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([])
    expect(pruneDatabase(db, EDGE)).toEqual({ taskInputTexts: 0, ticketScans: 0, usageScans: 0 })
    // With its scans gone a session would read as never scanned, and be read from byte 0 after every launch.
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([])
    expect(rows('ticket_scans')).toEqual(before)
  })

  it('never touches the session, its tickets or any event: only how far its records were read', () => {
    const runId = run('another-session', EDGE - DAY)
    appendEvent(db, runId, { type: 'message', role: 'user', text: 'File this', final: true })
    session('dismissed', NOW - DAY, { state: 'dismissed' })
    scan('dismissed')
    const ticket = { id: 'TOOL-1', title: 'A ticket', description: null, url: null, status: 'Todo', statusType: 'unstarted' as const, updatedAt: '2026-08-01T00:00:00.000Z' }
    recordTickets(db, 'claude', 'dismissed', { created: [{ ticket, at: EDGE - DAY, createdAt: EDGE - DAY }], seen: [] }, EDGE - DAY)
    const tables = ['external_sessions', 'runs', 'steps', 'events', 'linear_tickets', 'session_tickets']
    const before = tables.map(rows)
    expect(pruneDatabase(db, EDGE).ticketScans).toBe(1)
    expect(tables.map(rows)).toEqual(before)
  })

  it('reads a gone session that is listed again from the start, without a second copy of its tickets', () => {
    scan('back-again')
    const ticket = { id: 'TOOL-2', title: 'Made by the session', description: 'Why', url: 'https://linear.app/x/TOOL-2', status: 'Done', statusType: 'completed' as const, updatedAt: '2026-08-01T00:00:00.000Z' }
    const finds = { created: [{ ticket, at: EDGE - DAY, createdAt: EDGE - DAY }], seen: [] }
    recordTickets(db, 'claude', 'back-again', finds, EDGE - DAY)
    expect(pruneDatabase(db, EDGE).ticketScans).toBe(1)
    // Listed again: with no scan it is a candidate, read from byte 0.
    session('back-again', NOW)
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([{ provider: 'claude', nativeRef: 'back-again' }])
    expect(scansOf(db, 'ticket_scans', 'claude', 'back-again')).toEqual([])
    const stored = [rows('linear_tickets'), rows('session_tickets')]
    // The whole record read again finds the same creation: nothing changes and nothing is added.
    expect(recordTickets(db, 'claude', 'back-again', finds, NOW)).toBe(false)
    expect([rows('linear_tickets'), rows('session_tickets')]).toEqual(stored)
    expect(ticketsForSession(db, 'claude', 'back-again').map((t) => t.id)).toEqual(['TOOL-2'])
  })
})

describe('usage scans no pass reads any more', () => {
  const TOKENS = { input: 10, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 5, webSearches: 0 }
  /** A record read for usage at `at` (longer ago than the window unless a test says otherwise) that used some tokens. */
  const used = (nativeRef: string, path = `/records/${nativeRef}.jsonl`, at = EDGE - DAY): void => {
    setScan(db, 'usage_scans', 'claude', nativeRef, path, 1234, at, { lastKey: 'msg_0001' })
    addRecordUsage(db, 'claude', nativeRef, path, [{ model: 'model-a', variant: '', tokens: TOKENS }])
  }
  const usageRefs = (table: 'usage_scans' | 'record_usage') =>
    (db.prepare(`SELECT DISTINCT native_ref FROM ${table} ORDER BY native_ref`).all() as { native_ref: string }[]).map((r) => r.native_ref)

  it("removes a gone or dismissed session's usage scans past the window with the usage read from them, and keeps the rest", () => {
    session('dismissed', EDGE - 300 * DAY, { state: 'dismissed' })
    used('dismissed')
    used('dismissed', '/records/dismissed/subagents/agent-1.jsonl')
    used('gone')
    // Gone, but read inside the window: kept with its usage.
    used('gone-read-lately', undefined, NOW - DAY)
    // Tracked, however long idle: kept.
    session('tracked', EDGE - 300 * DAY)
    used('tracked')
    expect(pruneDatabase(db, EDGE)).toEqual({ taskInputTexts: 0, ticketScans: 0, usageScans: 3 })
    expect(usageRefs('usage_scans')).toEqual(['gone-read-lately', 'tracked'])
    expect(usageRefs('record_usage')).toEqual(['gone-read-lately', 'tracked'])
    expect(costsBySession(db).has('claude:dismissed')).toBe(false)
    // A second call changes nothing.
    expect(pruneDatabase(db, EDGE)).toEqual({ taskInputTexts: 0, ticketScans: 0, usageScans: 0 })
  })

  it('judges ticket and usage scans each on their own', () => {
    scan('gone-tickets-old')
    used('gone-tickets-old', undefined, NOW - DAY)
    expect(pruneDatabase(db, EDGE)).toEqual({ taskInputTexts: 0, ticketScans: 1, usageScans: 0 })
    expect(usageRefs('record_usage')).toEqual(['gone-tickets-old'])
  })
})

describe('unreferenced attachment files', () => {
  const sweep = (opts: Parameters<typeof sweepAttachments>[2] = {}) => sweepAttachments(db, EDGE, opts)
  /** A message that names these saved files as its attachments, recorded on a run. */
  const sentWith = (runId: string, ...paths: string[]) =>
    appendEvent(db, runId, { type: 'message', role: 'user', text: 'With files', final: true, images: paths.map((path) => ({ mediaType: 'image/png' as const, path })) })
  /** An event of another kind, as most of a run's are. */
  const otherEvent = (runId: string) => appendEvent(db, runId, { type: 'notice', message: 'Something else happened' })
  /** Whether the record has this saved file as named. */
  const noted = (path: string) => attachmentRefsAmong(db, [savedId(path)!]).size === 1
  /** Takes the events away, so a sweep that read them would throw, until `back()`. */
  const withoutEvents = () => {
    db.exec('ALTER TABLE events RENAME TO events_away')
    return () => db.exec('ALTER TABLE events_away RENAME TO events')
  }
  /** When the record of named attachments began, as stored. */
  const since = () => Number(getSetting(db, ATTACHMENT_REFS_SINCE_KEY))
  const loseSetting = () => db.prepare('DELETE FROM settings WHERE key = ?').run(ATTACHMENT_REFS_SINCE_KEY)

  it('removes a saved file older than the window that nothing in Orbit names, with or without an extension', async () => {
    const [png, bare] = [saved(OLD), saved(EDGE - 1, savedName(''))]
    expect(await sweep()).toEqual({ removed: 2, failed: 0 })
    expect([existsSync(png), existsSync(bare)]).toEqual([false, false])
  })

  it('lists and looks up files by the names saveAttachments gives them: an image, a file with an extension, a file with none', async () => {
    const data = Buffer.from('bytes').toString('base64')
    const stored = await saveAttachments([
      { mediaType: 'image/png', data },
      { mediaType: 'text/csv', name: 'Q3 numbers.CSV', data },
      { mediaType: 'application/octet-stream', name: 'Makefile', data },
      { mediaType: 'text/csv', name: 'unsent.csv', data },
    ])
    for (const { path } of stored) utimesSync(path, new Date(OLD), new Date(OLD))
    const [image, csv, bare, unsent] = stored
    // Named as a message records them: the image as an attachment, the files by their file lines.
    appendEvent(db, run('with-files', OLD), { type: 'message', role: 'user', text: 'Three files', final: true, images: [image!] })
    appendEvent(db, run('by-path', OLD), { type: 'message', role: 'user', text: `${fileLine({ path: csv!.path, name: 'Q3 numbers.CSV' })}\n${fileLine({ path: bare!.path, name: 'Makefile' })}\n\nRead them`, final: true })
    expect(await sweep()).toEqual({ removed: 1, failed: 0 })
    expect(stored.map((f) => existsSync(f.path))).toEqual([true, true, true, false])
    expect(unsent!.path.endsWith('.csv') && !bare!.path.includes('.', bare!.path.lastIndexOf('/'))).toBe(true)
  })

  it('keeps an old file sent into a live session, which no event records: it was noted as it went', async () => {
    const [sent, never] = [saved(OLD), saved(OLD)]
    // What replying into a live session does before it posts (sessions.ts); nothing else in the database names the file.
    noteAttachmentRefs(db, [savedId(sent)!])
    const before = fileState(sent)
    expect(await sweep()).toEqual({ removed: 1, failed: 0 })
    expect(fileState(sent)).toEqual(before)
    expect(existsSync(never)).toBe(false)
  })

  it('keeps a file a message event names, however old: as an attachment, in its text, or under an older data root', async () => {
    const [attached, inText, moved, imported] = [saved(OLD), saved(OLD, savedName('pdf')), saved(OLD), saved(OLD)]
    const runId = run('with-files', OLD)
    appendEvent(db, runId, { type: 'message', role: 'user', text: 'See the screenshot', final: true, images: [{ mediaType: 'image/png', path: attached }] })
    appendEvent(db, runId, { type: 'message', role: 'user', text: `${fileLine({ path: inText, name: 'Q3 plan.pdf' })}\n\nRead it`, final: true })
    // Recorded before the data root moved: the file is served by its name from wherever the folder is now.
    const oldRoot = `/Users/someone/Documents/orbit/attachments/${moved.slice(moved.lastIndexOf('/') + 1)}`
    appendEvent(db, runId, { type: 'message', role: 'user', text: 'From before the move', final: true, images: [{ mediaType: 'image/png', path: oldRoot }] })
    // A reply imported from an observed session's record carries its paths as text.
    appendEvent(db, run('observed', OLD), { type: 'message', role: 'user', text: `Look\n\nAttached image: ${imported}`, final: true })
    const before = [attached, inText, moved, imported].map(fileState)
    expect(await sweep()).toEqual({ removed: 0, failed: 0 })
    expect([attached, inText, moved, imported].map(fileState)).toEqual(before)
  })

  it('keeps a file saved this launch that only memory holds (a held reply, a send not yet recorded)', async () => {
    const [held] = await saveAttachments([{ mediaType: 'image/png', data: Buffer.from('held').toString('base64') }])
    const before = fileState(held!.path)
    expect(await sweepAttachments(db, Date.now() - RETENTION_MS)).toEqual({ removed: 0, failed: 0 })
    expect(fileState(held!.path)).toEqual(before)
  })

  it('keeps an unreferenced file inside the window, and one modified exactly at its edge', async () => {
    const [recent, edge] = [saved(NOW - DAY), saved(EDGE)]
    const before = [recent, edge].map(fileState)
    expect(await sweep()).toEqual({ removed: 0, failed: 0 })
    expect([recent, edge].map(fileState)).toEqual(before)
  })

  it('touches only regular files named as saved attachments', async () => {
    const stray = saved(OLD, 'notes.txt')
    const target = saved(OLD, 'kept-elsewhere.png')
    const link = join(attachmentsDir(), savedName())
    symlinkSync(target, link)
    lutimesSync(link, new Date(OLD), new Date(OLD))
    const folder = join(attachmentsDir(), savedName(''))
    mkdirSync(folder)
    utimesSync(folder, new Date(OLD), new Date(OLD))
    expect(await sweep()).toEqual({ removed: 0, failed: 0 })
    expect([stray, target, link, folder].map((p) => existsSync(p))).toEqual([true, true, true, true])
  })

  it('removes nothing when there is no attachments folder', async () => {
    expect(await sweep()).toEqual({ removed: 0, failed: 0 })
  })

  it('removes nothing once told to stop', async () => {
    const path = saved(OLD)
    expect(await sweep({ stopped: () => true })).toEqual({ removed: 0, failed: 0 })
    expect(existsSync(path)).toBe(true)
  })

  it('stops removing once told to: the files left go at the next launch', async () => {
    const paths = [saved(OLD), saved(OLD), saved(OLD)]
    const left = () => paths.filter((p) => existsSync(p)).length
    // Told to stop once the first is gone.
    expect(await sweep({ stopped: () => left() < paths.length })).toEqual({ removed: 1, failed: 0 })
    expect(left()).toBe(2)
    expect(await sweep()).toEqual({ removed: 2, failed: 0 })
    expect(left()).toBe(0)
  })

  it('counts a file it could not remove and leaves it', async () => {
    const path = saved(OLD)
    chmodSync(attachmentsDir(), 0o500)
    expect(await sweep()).toEqual({ removed: 0, failed: 1 })
    expect(existsSync(path)).toBe(true)
  })

  it('counts a file it could not check and leaves it, and still sweeps', async () => {
    const paths = [saved(OLD), saved(OLD)]
    // The folder lists, but nothing in it can be read.
    chmodSync(attachmentsDir(), 0o600)
    expect(await sweep()).toEqual({ removed: 0, failed: 2 })
    chmodSync(attachmentsDir(), 0o700)
    expect(paths.map((p) => existsSync(p))).toEqual([true, true])
  })

  it('keeps a file a stored event names though nothing noted it, and has it in the record afterwards', async () => {
    const [named, byAnotherBuild, unnamed] = [saved(OLD), saved(OLD), saved(OLD)]
    const runId = run('with-files', OLD)
    sentWith(runId, named)
    // Stored by a build that notes nothing, straight into the table.
    db.prepare("INSERT INTO events (run_id, seq, type, payload, at) VALUES (?, 99, 'message', ?, 0)").run(runId, JSON.stringify({ type: 'message', role: 'user', text: `Look\n\nAttached image: ${byAnotherBuild}`, final: true }))
    expect([noted(named), noted(byAnotherBuild)]).toEqual([false, false])
    expect(await sweep()).toEqual({ removed: 1, failed: 0 })
    expect([existsSync(named), existsSync(byAnotherBuild), existsSync(unnamed)]).toEqual([true, true, false])
    expect([noted(named), noted(byAnotherBuild), noted(unnamed)]).toEqual([true, true, false])
  })

  it('reads no event when no old file is left to ask about: none old enough, or every old one already known to be named', async () => {
    saved(NOW - DAY)
    let back = withoutEvents()
    expect(await sweep()).toEqual({ removed: 0, failed: 0 })
    back()
    const named = saved(OLD)
    sentWith(run('with-file', OLD), named)
    expect(await sweep()).toEqual({ removed: 0, failed: 0 })
    // The next launch finds it in the record.
    back = withoutEvents()
    expect(await sweep()).toEqual({ removed: 0, failed: 0 })
    expect(existsSync(named)).toBe(true)
    // An old file the record does not have sends it to the events again.
    saved(OLD)
    await expect(sweep()).rejects.toThrow('no such table: events')
    back()
  })

  it('reads the events in slices: a slice that ends inside a run loses none of what it names', async () => {
    const named = Array.from({ length: 5 }, () => saved(OLD))
    const unnamed = saved(OLD)
    const [long, short] = [run('long', OLD), run('short', OLD)]
    // One run's messages among its other events, another run's between them: slices of two events cut through both.
    sentWith(long, named[0]!)
    otherEvent(long)
    otherEvent(long)
    sentWith(long, named[1]!, named[2]!)
    sentWith(short, named[3]!)
    otherEvent(long)
    sentWith(long, named[4]!)
    expect(await sweep({ eventsPerSlice: 2 })).toEqual({ removed: 1, failed: 0 })
    expect(named.map((p) => existsSync(p))).toEqual([true, true, true, true, true])
    expect(existsSync(unnamed)).toBe(false)
  })

  it('reads on past messages that name other files: only finding every file it asked about ends the read early', async () => {
    const [named, unnamed] = [saved(OLD), saved(OLD)]
    const runId = run('many-files', OLD)
    // Two files saved lately, so not asked about, named first; the old file's message comes two slices later.
    sentWith(runId, saved(NOW - DAY), saved(NOW - DAY))
    otherEvent(runId)
    sentWith(runId, named)
    expect(await sweep({ eventsPerSlice: 1 })).toEqual({ removed: 1, failed: 0 })
    expect([existsSync(named), existsSync(unnamed)]).toEqual([true, false])
  })

  it('reads to the last event, one stored while it reads included', async () => {
    const [early, late] = [saved(OLD), saved(OLD)]
    const runId = run('still-going', OLD)
    sentWith(runId, early)
    otherEvent(runId)
    // Asked whether to stop twice while the two files are listed, then after the first slice: by then a message naming
    // the other file has been stored.
    let asked = 0
    const storing = () => {
      if (++asked === 3) sentWith(runId, late)
      return false
    }
    expect(await sweep({ eventsPerSlice: 2, stopped: storing })).toEqual({ removed: 0, failed: 0 })
    expect([existsSync(early), existsSync(late), noted(late)]).toEqual([true, true, true])
  })

  it('removes nothing when stopped between slices, even if the quit is then dropped: what was not read may name any file', async () => {
    const [named, unnamed] = [saved(OLD), saved(OLD)]
    const runId = run('long', OLD)
    for (let i = 0; i < 4; i++) otherEvent(runId)
    sentWith(runId, named)
    // Not while the two files are listed; yes after the first slice; never again.
    let asked = 0
    expect(await sweep({ eventsPerSlice: 2, stopped: () => ++asked === 3 })).toEqual({ removed: 0, failed: 0 })
    expect([existsSync(named), existsSync(unnamed), noted(named)]).toEqual([true, true, false])
    expect(await sweep({ eventsPerSlice: 2 })).toEqual({ removed: 1, failed: 0 })
    expect([existsSync(named), existsSync(unnamed)]).toEqual([true, false])
  })

  it('ends at the listing when told to stop there: no event is read', async () => {
    const path = saved(OLD)
    const back = withoutEvents()
    let asked = 0
    expect(await sweep({ stopped: () => ++asked === 1 })).toEqual({ removed: 0, failed: 0 })
    back()
    expect(existsSync(path)).toBe(true)
  })

  it('never removes a file saved before the record began, whatever its age and whatever names it', async () => {
    const [before, beforeAndNamed, after] = [saved(BEGAN - 1), saved(BEGAN - DAY), saved(BEGAN)]
    sentWith(run('with-file', OLD), beforeAndNamed)
    const kept = [before, beforeAndNamed].map(fileState)
    // Both unnamed files are far older than the window: only the one saved once the record had begun follows the rule.
    expect(await sweep()).toEqual({ removed: 1, failed: 0 })
    expect([before, beforeAndNamed].map(fileState)).toEqual(kept)
    expect(existsSync(after)).toBe(false)
  })

  it('begins its record with the first pass: every file already saved is kept, and those saved later follow the rule', async () => {
    loseSetting()
    const [already, alreadyNamed] = [saved(OLD), saved(NOW - DAY)]
    // What a reply sent into a live session before the record began left behind: named only in that session's own transcript.
    writeFileSync(join(root, 'elsewhere.jsonl'), `${JSON.stringify({ type: 'user', message: { content: `Look\n\nAttached image: ${alreadyNamed}` } })}\n`)
    expect(await sweep({ now })).toEqual({ removed: 0, failed: 0 })
    expect(since()).toBe(NOW)
    // Long after, with everything here past the window.
    const later = saved(NOW + DAY)
    const longAfter = NOW + 2 * RETENTION_MS
    expect(await sweepAttachments(db, longAfter - RETENTION_MS, { now: () => longAfter })).toEqual({ removed: 1, failed: 0 })
    expect([existsSync(already), existsSync(alreadyNamed), existsSync(later)]).toEqual([true, true, false])
    expect(since()).toBe(NOW)
  })

  it('moves the beginning of its record forward when the setting is lost, never back', async () => {
    const [named, unnamed] = [saved(OLD), saved(OLD)]
    sentWith(run('with-file', OLD), named)
    loseSetting()
    // Nothing saved before this moment can be told unnamed any more: both stay.
    expect(await sweep({ now })).toEqual({ removed: 0, failed: 0 })
    expect([existsSync(named), existsSync(unnamed), since()]).toEqual([true, true, NOW])
    // A later pass, a clock set back, more messages stored: the beginning stays where it was put.
    expect(await sweep({ now: () => NOW - 30 * DAY })).toEqual({ removed: 0, failed: 0 })
    sentWith(run('another', OLD), saved(OLD))
    expect(await sweep({ now: () => NOW + DAY })).toEqual({ removed: 0, failed: 0 })
    expect([existsSync(unnamed), since()]).toEqual([true, NOW])
  })
})

describe('runRetention', () => {
  /** One of each: what goes under every rule, and what stays. */
  function seed() {
    input('old-input', { consumedAt: EDGE - DAY })
    input('new-input', { consumedAt: NOW - DAY })
    session('dismissed', EDGE - DAY, { state: 'dismissed' })
    session('busy', NOW - DAY)
    scan('dismissed')
    scan('busy')
    const runId = run('with-file', OLD)
    const kept = saved(OLD)
    appendEvent(db, runId, { type: 'message', role: 'user', text: 'Kept', final: true, images: [{ mediaType: 'image/png', path: kept }] })
    return { kept, gone: saved(OLD) }
  }
  /** One pass, at once; resolves to what it logged. */
  const pass = async (over: Parameters<typeof runRetention>[1] = {}) => {
    const lines: string[] = []
    await runRetention(db, { now, delayMs: 0, log: (m) => lines.push(m), ...over })
    return lines
  }

  it('applies every rule and logs how many rows and files each removed, and nothing of their content', async () => {
    const { kept, gone } = seed()
    const lines = await pass()
    expect(lines).toEqual([
      '[orbit] retention: cleared 1 consumed task input texts, removed 1 ticket scan rows and 0 usage scan rows',
      '[orbit] retention: removed 1 unreferenced attachment files',
    ])
    expect(row('todo_inputs', 'old-input')['final_text']).toBe('')
    expect(row('todo_inputs', 'new-input')['final_text']).toBe(SECRET)
    expect(scannedRefs()).toEqual(['busy'])
    expect([existsSync(kept), existsSync(gone)]).toEqual([true, false])
    const logged = lines.join('\n')
    for (const content of [SECRET, 'Billing export', 'dismissed', root, '00000000-0000-4000-8000', '.png', 'attachments/']) expect(logged).not.toContain(content)
  })

  it('removes nothing more, and logs nothing, when run again', async () => {
    const { kept } = seed()
    await pass()
    const tables = ['todo_inputs', 'ticket_scans', 'external_sessions', 'runs', 'events']
    const before = [tables.map(rows), fileState(kept)]
    expect(await pass()).toEqual([])
    expect([tables.map(rows), fileState(kept)]).toEqual(before)
  })

  it("does nothing in its caller's turn: the launch step that starts it never waits on it", async () => {
    seed()
    const running = pass()
    expect(row('todo_inputs', 'old-input')['final_text']).toBe(SECRET)
    expect(scannedRefs()).toEqual(['busy', 'dismissed'])
    expect(await running).toHaveLength(2)
  })

  it('still applies the database rules, and resolves, when the file sweep fails; the failure is logged without a path', async () => {
    const { gone } = seed()
    // The folder cannot be listed.
    chmodSync(attachmentsDir(), 0o000)
    const lines = await pass()
    expect(lines).toEqual([
      '[orbit] retention: cleared 1 consumed task input texts, removed 1 ticket scan rows and 0 usage scan rows',
      '[orbit] retention: the attachment sweep failed: EACCES',
    ])
    expect(row('todo_inputs', 'old-input')['final_text']).toBe('')
    expect(scannedRefs()).toEqual(['busy'])
    chmodSync(attachmentsDir(), 0o700)
    expect(existsSync(gone)).toBe(true)
  })

  it('still sweeps the files, and resolves, when the database rules fail; nothing of theirs is half applied', async () => {
    const { gone } = seed()
    // The second rule cannot run: the first must not stand alone.
    db.exec('ALTER TABLE ticket_scans RENAME TO ticket_scans_away')
    const lines = await pass()
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/^\[orbit\] retention: the database rules failed: /)
    expect(lines[1]).toBe('[orbit] retention: removed 1 unreferenced attachment files')
    expect(row('todo_inputs', 'old-input')['final_text']).toBe(SECRET)
    expect(existsSync(gone)).toBe(false)
  })

  it('says how many files it could not remove', async () => {
    seed()
    chmodSync(attachmentsDir(), 0o500)
    expect((await pass())[1]).toBe('[orbit] retention: removed 0 unreferenced attachment files, 1 could not be checked or removed')
  })

  it('does nothing once Orbit is quitting', async () => {
    const { gone } = seed()
    expect(await pass({ stopped: () => true })).toEqual([])
    expect(row('todo_inputs', 'old-input')['final_text']).toBe(SECRET)
    expect(existsSync(gone)).toBe(true)
  })

  it('leaves a dismissed outside session where it is, however long idle: its row is what keeps it off the board', async () => {
    session('dismissed-long-ago', EDGE - 300 * DAY, { state: 'dismissed' })
    const before = rows('external_sessions')
    await pass()
    expect(rows('external_sessions')).toEqual(before)
  })
})
