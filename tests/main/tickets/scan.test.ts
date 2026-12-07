import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { outsideRows } from '../../../src/main/outside/file'
import { subagentRecords } from '../../../src/main/outside/sources/claude'
import type { OutsideSession } from '../../../src/main/outside/sources/types'
import { BACKGROUND_STALE_AFTER_MS } from '../../../src/shared/status'
import { openDb } from '../../../src/main/store/db'
import { upsertExternalSession } from '../../../src/main/store/external'
import { storedRoutines } from '../../../src/main/store/routines'
import { scanCandidates, scansOf, setScan } from '../../../src/main/store/scans'
import { getSetting, setSetting } from '../../../src/main/store/settings'
import { ticketsBySession } from '../../../src/main/store/tickets'
import { PENDING_HOLD_MS } from '../../../src/main/tickets/parse'
import {
  RECORD_SCAN_VERSION,
  RECORD_SCAN_VERSION_KEY,
  RESCAN_ACTIVE_WITHIN_MS,
  scanSessionTickets,
  TICKET_WIDE_READ_STEPS,
} from '../../../src/main/tickets/scan'
import { fakeSource, recordSessions, recordSources } from '../outside/fakeSources'
import { storedArtifacts } from '../../../src/main/store/claudeArtifacts'
import { artifactResult, artifactUse, PAGE } from './artifactFixtures'
import { http, listBody, listRunsBody, run, trigger, TRIGGER_ID, triggerCall, triggerResult } from './routineFixtures'

/** Bytes the scan's record reads took from disk, as readLinesFrom reads them (at most `maxBytes` past `from`). */
const disk = vi.hoisted(() => ({ bytes: 0 }))
vi.mock('../../../src/main/outside/thread/tail', async (original) => {
  const mod = await original<typeof import('../../../src/main/outside/thread/tail')>()
  return {
    ...mod,
    readLinesFrom: async (path: string, from: number, maxBytes = Infinity) => {
      const read = await mod.readLinesFrom(path, from, maxBytes)
      if (read) disk.bytes += Math.max(0, Math.min(maxBytes, read.size - from))
      return read
    },
  }
})

const NOW = Date.parse('2026-12-02T12:00:00.000Z')
let root: string
let db: DatabaseSync
let logs: string[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-tickets-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(join(root, 'orbit.db'))
  logs = []
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const session = recordSessions(NOW)

const issue = (id: string, status = 'Backlog', statusType = 'backlog') =>
  JSON.stringify({
    id,
    uuid: `uuid-${id}`,
    title: `Ticket ${id}`,
    description: `What ${id} is for.`,
    url: `https://linear.app/sectionai/issue/${id}/ticket`,
    status,
    statusType,
    updatedAt: '2026-12-02T11:00:00.000Z',
  })

interface LineOpts {
  useId?: string
  /** The call line's time; an hour before NOW unless given. */
  at?: number
  sessionId?: string
}

/** A Claude save_issue call line. */
const callLine = (id: string, { useId = `toolu_${id}`, at = NOW - 3_600_000, sessionId }: LineOpts = {}): string =>
  JSON.stringify({
    type: 'assistant',
    ...(sessionId ? { sessionId } : {}),
    timestamp: new Date(at).toISOString(),
    message: { content: [{ type: 'tool_use', id: useId, name: 'mcp__claude_ai_Linear__save_issue', input: { team: 'Intelligence', title: `Ticket ${id}` } }] },
  }) + '\n'

/** That call's result line. */
const resultLine = (id: string, { useId = `toolu_${id}`, at = NOW - 3_599_000, sessionId }: LineOpts = {}): string =>
  JSON.stringify({
    type: 'user',
    ...(sessionId ? { sessionId } : {}),
    timestamp: new Date(at).toISOString(),
    message: { content: [{ type: 'tool_result', tool_use_id: useId, content: [{ type: 'text', text: issue(id) }] }] },
  }) + '\n'

/** A Claude save_issue call and its result, as two transcript lines. */
const created = (id: string, opts: LineOpts = {}): string => callLine(id, opts) + resultLine(id, opts)

const filler = (text: string): string => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\n'

const add = (s: OutsideSession, record: string, paths: Map<string, string>): string => {
  upsertExternalSession(db, s)
  const path = join(root, `${s.nativeRef}.jsonl`)
  writeFileSync(path, record)
  paths.set(s.nativeRef, path)
  return path
}

const ids = (provider: string, ref: string) => (ticketsBySession(db).get(`${provider}:${ref}`) ?? []).map((t) => t.id)
const scanOf = (ref: string, path: string) => scansOf(db, 'ticket_scans', 'claude', ref).find((s) => s.path === path)

describe('scanSessionTickets', () => {
  it('finds a created ticket and stores where it read to', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const record = filler('Planning') + created('INT-2548')
    const path = add(s, record, paths)
    expect((await scanSessionTickets(db, recordSources(paths), { now: () => NOW })).tickets).toBe(true)
    expect(ids('claude', s.nativeRef)).toEqual(['INT-2548'])
    expect(scansOf(db, 'ticket_scans', 'claude', s.nativeRef)).toEqual([{ path, scannedTo: Buffer.byteLength(record), scannedAt: NOW - 1 }])
  })

  it('stamps the scan a millisecond before its second starts, so activity within that second is still newer', async () => {
    const paths = new Map<string, string>()
    // A Codex rollout stamps whole seconds: activity at NOW, scanned 250 ms into the same second.
    const s = session({ lastActivityAt: NOW })
    add(s, created('INT-1'), paths)
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 250 })
    expect(scansOf(db, 'ticket_scans', 'claude', s.nativeRef)[0]?.scannedAt).toBe(NOW - 1)
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([{ provider: 'claude', nativeRef: s.nativeRef }])
    // Scanned in a later second, it is not.
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 1_000 })
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([])
  })

  it('reads only what the record gained since the last scan', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const path = add(s, created('INT-1'), paths)
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW })
    const first = scanOf(s.nativeRef, path)!.scannedTo
    // Rewrite the already-read part, same length, so a re-read would find a different ticket; append a new one.
    const head = created('INT-9')
    expect(Buffer.byteLength(head)).toBe(first)
    writeFileSync(path, head)
    appendFileSync(path, created('INT-2'))
    upsertExternalSession(db, { ...s, lastActivityAt: NOW + 500 })
    expect((await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 1000 })).tickets).toBe(true)
    expect(ids('claude', s.nativeRef)).toEqual(['INT-1', 'INT-2'])
  })

  it('reads a record that shrank from its start', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const path = add(s, filler('x'.repeat(4000)) + created('INT-1'), paths)
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW })
    writeFileSync(path, created('INT-3'))
    upsertExternalSession(db, { ...s, lastActivityAt: NOW + 500 })
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 1000 })
    expect(ids('claude', s.nativeRef)).toEqual(['INT-1', 'INT-3'])
  })

  it('reads a record found at a new path from its start, and forgets the old path', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const old = add(s, filler('x'.repeat(4000)) + created('INT-1'), paths)
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW })
    // The new record is longer than where the old one was read to, so only reading it from its start finds INT-4.
    const moved = join(root, 'moved.jsonl')
    writeFileSync(moved, created('INT-4') + filler('y'.repeat(5000)))
    paths.set(s.nativeRef, moved)
    upsertExternalSession(db, { ...s, lastActivityAt: NOW + 500 })
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 1000 })
    expect(ids('claude', s.nativeRef)).toEqual(['INT-1', 'INT-4'])
    expect(scansOf(db, 'ticket_scans', 'claude', s.nativeRef).map((x) => x.path)).toEqual([moved])
    expect(old).not.toBe(moved)
  })

  it('a forked copy of a transcript does not take the parent ticket', async () => {
    const paths = new Map<string, string>()
    const parent = session({ lastActivityAt: NOW - 120_000 })
    const child = session({ lastActivityAt: NOW - 60_000 })
    add(parent, created('INT-7'), paths)
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW })
    add(child, created('INT-7') + created('INT-8'), paths)
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 1000 })
    expect(ids('claude', parent.nativeRef)).toEqual(['INT-7'])
    expect(ids('claude', child.nativeRef)).toEqual(['INT-8'])
  })

  it('a session with no record yet is passed over without blocking the others', async () => {
    const paths = new Map<string, string>()
    const none = session({ lastActivityAt: NOW - 30_000 })
    upsertExternalSession(db, none)
    const s = session({ lastActivityAt: NOW - 60_000 })
    add(s, created('INT-5'), paths)
    expect((await scanSessionTickets(db, recordSources(paths), { now: () => NOW, limit: 1 })).tickets).toBe(false)
    expect(scansOf(db, 'ticket_scans', 'claude', none.nativeRef)).toEqual([{ path: '', scannedTo: 0, scannedAt: NOW - 1 }])
    expect((await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 1000, limit: 1 })).tickets).toBe(true)
    expect(ids('claude', s.nativeRef)).toEqual(['INT-5'])
    // Once its record appears and the session moves, it is read and its empty-path mark forgotten.
    const path = add({ ...none, lastActivityAt: NOW + 1500 }, created('INT-6'), paths)
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 2000, limit: 1 })
    expect(ids('claude', none.nativeRef)).toEqual(['INT-6'])
    expect(scansOf(db, 'ticket_scans', 'claude', none.nativeRef).map((x) => x.path)).toEqual([path])
  })

  it('reads a record longer than one step over several passes, with no new activity needed', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const first = created('INT-1')
    add(s, first + created('INT-2') + created('INT-3'), paths)
    // The first step ends after INT-2's call line, before its result: the call (an hour old) must not be lost.
    const step = Buffer.byteLength(first) + Buffer.byteLength(callLine('INT-2')) + 5
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW, readBytes: step })
    expect(ids('claude', s.nativeRef)).toEqual(['INT-1'])
    // The session has not moved, yet the cut-short record is taken up again until it is read through.
    for (let i = 1; i < 6; i++) await scanSessionTickets(db, recordSources(paths), { now: () => NOW + i, readBytes: step })
    expect(ids('claude', s.nativeRef)).toEqual(['INT-1', 'INT-2', 'INT-3'])
  })

  it('a call exactly where the read starts, its result beyond the step, is found by one wider read', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const step = 1_000
    // A few steps of other lines between the call and its result: beyond the step, within the wider read.
    let between = ''
    while (Buffer.byteLength(between) < (TICKET_WIDE_READ_STEPS - 2) * step) between += filler(`line ${between.length} `.padEnd(80, '.'))
    const record = callLine('INT-11') + between + resultLine('INT-11')
    expect(Buffer.byteLength(record)).toBeGreaterThan(2 * step)
    expect(Buffer.byteLength(record)).toBeLessThan(TICKET_WIDE_READ_STEPS * step)
    add(s, record, paths)
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW, readBytes: step })
    expect(ids('claude', s.nativeRef)).toEqual(['INT-11'])
  })

  it('a call at the read start whose result lies beyond even the wider read is passed, not read forever', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const step = 1_000
    const between = Array.from({ length: (TICKET_WIDE_READ_STEPS + 2) * 12 }, (_, i) => filler(`line ${i} `.padEnd(80, '.'))).join('')
    const path = add(s, callLine('INT-12') + between + resultLine('INT-12') + created('INT-13'), paths)
    for (let i = 0; i < 20; i++) await scanSessionTickets(db, recordSources(paths), { now: () => NOW + i, readBytes: step })
    expect(ids('claude', s.nativeRef)).toEqual(['INT-13'])
    expect(scanOf(s.nativeRef, path)?.scannedAt).toBeGreaterThan(0)
  })

  it('passes over a single line longer than the step instead of stopping at it', async () => {
    const paths = new Map<string, string>()
    const s = session()
    add(s, filler('y'.repeat(5000)) + created('INT-4'), paths)
    for (let i = 0; i < 10; i++) await scanSessionTickets(db, recordSources(paths), { now: () => NOW + i, readBytes: 1000 })
    expect(ids('claude', s.nativeRef)).toEqual(['INT-4'])
  })

  it('a record held before a call still waiting is read again next pass, until the hold ends', async () => {
    const paths = new Map<string, string>()
    const s = session({ lastActivityAt: NOW - 30_000 })
    const head = filler('Filing the ticket')
    const path = add(s, head + callLine('INT-14', { at: NOW - 20_000 }), paths)
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW })
    // Held at the call, and marked to be read again though the session has not moved.
    expect(scanOf(s.nativeRef, path)).toEqual({ path, scannedTo: Buffer.byteLength(head), scannedAt: 0 })
    appendFileSync(path, resultLine('INT-14', { at: NOW + 5_000 }))
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 10_000 })
    expect(ids('claude', s.nativeRef)).toEqual(['INT-14'])
    expect(scanOf(s.nativeRef, path)?.scannedAt).toBe(NOW + 9_999)

    // A call that never gets its result holds the record only PENDING_HOLD_MS.
    appendFileSync(path, callLine('INT-15', { at: NOW + 20_000 }))
    upsertExternalSession(db, { ...s, lastActivityAt: NOW + 20_000 })
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 30_000 })
    expect(scanOf(s.nativeRef, path)?.scannedAt).toBe(0)
    const late = NOW + 20_000 + PENDING_HOLD_MS + 1_000
    await scanSessionTickets(db, recordSources(paths), { now: () => late })
    expect(scanOf(s.nativeRef, path)).toMatchObject({ scannedAt: Math.floor(late / 1000) * 1000 - 1 })
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([])
  })

  it('logs an unreadable record and goes on', async () => {
    const paths = new Map<string, string>()
    const bad = session({ lastActivityAt: NOW })
    upsertExternalSession(db, bad)
    // A folder where the record should be: it exists but cannot be read as one (a missing file is no record yet).
    paths.set(bad.nativeRef, root)
    const s = session()
    add(s, created('INT-6'), paths)
    expect((await scanSessionTickets(db, recordSources(paths), { now: () => NOW, log: (m) => logs.push(m) })).tickets).toBe(true)
    expect(logs.some((m) => m.includes(bad.nativeRef))).toBe(true)
    expect(ids('claude', s.nativeRef)).toEqual(['INT-6'])
  })

  it('a record that fails to read keeps the offset it had, marked read now', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const record = created('INT-1')
    const path = add(s, record, paths)
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW })
    // Replaced by a folder: it opens but cannot be read.
    rmSync(path)
    mkdirSync(path)
    upsertExternalSession(db, { ...s, lastActivityAt: NOW + 500 })
    expect((await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 1000, log: (m) => logs.push(m) })).tickets).toBe(false)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain(s.nativeRef)
    expect(scansOf(db, 'ticket_scans', 'claude', s.nativeRef)).toEqual([{ path, scannedTo: Buffer.byteLength(record), scannedAt: NOW + 999 }])
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([])
  })

  it('a failing record lookup is logged and the session marked read where it was', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const record = created('INT-1')
    const path = add(s, record, paths)
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW })
    upsertExternalSession(db, { ...s, lastActivityAt: NOW + 500 })
    const failing = recordSources(paths, {
      recordPath: async () => {
        throw new Error('EACCES: permission denied')
      },
    })
    await scanSessionTickets(db, failing, { now: () => NOW + 1000, log: (m) => logs.push(m) })
    expect(logs[0]).toMatch(/permission denied/)
    expect(scansOf(db, 'ticket_scans', 'claude', s.nativeRef)).toEqual([{ path, scannedTo: Buffer.byteLength(record), scannedAt: NOW + 999 }])
  })

  it('a pass never reads more than its budget plus one step; a wide re-read it cannot afford is deferred, not lost', async () => {
    const paths = new Map<string, string>()
    const step = 1_000
    const budget = TICKET_WIDE_READ_STEPS * step
    const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => filler(`${tag} ${i} `.padEnd(80, '.'))).join('')
    // Two long records taken over several passes, the most recently active first.
    const a = session({ lastActivityAt: NOW - 10_000 })
    add(a, lines(20, 'a') + created('INT-81') + lines(20, 'a') + created('INT-82'), paths)
    const c = session({ lastActivityAt: NOW - 20_000 })
    add(c, lines(30, 'c') + created('INT-83'), paths)
    const d = session({ lastActivityAt: NOW - 30_000 })
    add(d, created('INT-84'), paths)
    // The least active: a call where its read starts whose result needs the wide re-read.
    const b = session({ lastActivityAt: NOW - 40_000 })
    let between = ''
    while (Buffer.byteLength(between) < (TICKET_WIDE_READ_STEPS - 2) * step) between += filler(`b ${between.length} `.padEnd(80, '.'))
    const bPath = add(b, callLine('INT-85') + between + resultLine('INT-85'), paths)

    const all = () => [a, c, d, b].flatMap((s) => ids('claude', s.nativeRef))
    const perPass: number[] = []
    let deferred = false
    while (all().length < 5) {
      disk.bytes = 0
      await scanSessionTickets(db, recordSources(paths), { now: () => NOW + perPass.length * 1_000, readBytes: step, passBytes: budget })
      perPass.push(disk.bytes)
      // Reached but not affordable: kept at its offset, to be read again next pass.
      if (ids('claude', b.nativeRef).length === 0 && scanOf(b.nativeRef, bPath)?.scannedAt === 0) {
        expect(scanOf(b.nativeRef, bPath)).toEqual({ path: bPath, scannedTo: 0, scannedAt: 0 })
        deferred = true
      }
      expect(perPass.length).toBeLessThan(30)
    }
    for (const bytes of perPass) expect(bytes).toBeLessThanOrEqual(budget + step)
    expect(perPass.every((bytes) => bytes > 0)).toBe(true)
    expect(deferred).toBe(true)
    expect(ids('claude', a.nativeRef)).toEqual(['INT-81', 'INT-82'])
    expect(ids('claude', c.nativeRef)).toEqual(['INT-83'])
    expect(ids('claude', d.nativeRef)).toEqual(['INT-84'])
    expect(ids('claude', b.nativeRef)).toEqual(['INT-85'])
  })

  it('reads only sessions of the providers it has sources for, before the limit', async () => {
    const paths = new Map<string, string>()
    // A newer Codex run would take the only slot were candidates not filtered by provider first.
    db.exec('PRAGMA foreign_keys = OFF')
    db.prepare("INSERT INTO runs (id, step_id, provider, status, native_ref, started_at, last_event_at) VALUES ('r1', 's', 'codex', 'idle', 'codex-ref', ?, ?)").run(
      NOW,
      NOW,
    )
    db.exec('PRAGMA foreign_keys = ON')
    const s = session()
    add(s, created('INT-21'), paths)
    expect((await scanSessionTickets(db, recordSources(paths), { now: () => NOW, limit: 1 })).tickets).toBe(true)
    expect(ids('claude', s.nativeRef)).toEqual(['INT-21'])
    expect(scansOf(db, 'ticket_scans', 'codex', 'codex-ref')).toEqual([])
  })

  it('never reads a Gemini session for tickets, nor lets one take a slot', async () => {
    db.exec('PRAGMA foreign_keys = OFF')
    db.prepare("INSERT INTO runs (id, step_id, provider, status, native_ref, started_at, last_event_at) VALUES ('r1', 's', 'gemini', 'idle', 'gemini-ref', ?, ?)").run(
      NOW,
      NOW,
    )
    db.exec('PRAGMA foreign_keys = ON')
    const recordPath = vi.fn(async () => null)
    const paths = new Map<string, string>()
    const s = session()
    add(s, created('INT-22'), paths)
    expect((await scanSessionTickets(db, [...recordSources(paths), fakeSource('gemini', { recordPath })], { now: () => NOW, limit: 1 })).tickets).toBe(true)
    expect(recordPath).not.toHaveBeenCalled()
    expect(ids('claude', s.nativeRef)).toEqual(['INT-22'])
    expect(scansOf(db, 'ticket_scans', 'gemini', 'gemini-ref')).toEqual([])
  })
})

describe('subagent records', () => {
  /** A session whose record has a subagents folder beside it, read through the Claude source's own listing. */
  const withSubagents = (s: OutsideSession, paths: Map<string, string>, record: string, agents: Record<string, string>) => {
    const path = add(s, record, paths)
    const dir = join(root, s.nativeRef, 'subagents')
    mkdirSync(dir, { recursive: true })
    for (const [name, text] of Object.entries(agents)) writeFileSync(join(dir, name), text)
    return { path, dir }
  }

  it('lists only the agent transcripts in a record subagents folder, by name, and none when it has no folder', async () => {
    const s = session()
    const paths = new Map<string, string>()
    const { path, dir } = withSubagents(s, paths, filler('x'), { 'agent-b2.jsonl': '', 'agent-a1.jsonl': '', 'agent-a1.meta.json': '{}', 'notes.jsonl': '' })
    expect(await subagentRecords(path)).toEqual([join(dir, 'agent-a1.jsonl'), join(dir, 'agent-b2.jsonl')])
    expect(await subagentRecords(join(root, 'no-such.jsonl'))).toEqual([])
  })

  it("lists a dynamic workflow's agent transcripts after the session's own, each run's by name", async () => {
    const s = session()
    const paths = new Map<string, string>()
    const { path, dir } = withSubagents(s, paths, filler('x'), { 'agent-a1.jsonl': '' })
    for (const [run, names] of [['wf_b', ['agent-w2.jsonl', 'agent-w1.jsonl', 'journal.jsonl']], ['wf_a', ['agent-v1.jsonl']]] as const) {
      mkdirSync(join(dir, 'workflows', run), { recursive: true })
      for (const name of names) writeFileSync(join(dir, 'workflows', run, name), '')
    }
    expect(await subagentRecords(path)).toEqual([
      join(dir, 'agent-a1.jsonl'),
      join(dir, 'workflows', 'wf_a', 'agent-v1.jsonl'),
      join(dir, 'workflows', 'wf_b', 'agent-w1.jsonl'),
      join(dir, 'workflows', 'wf_b', 'agent-w2.jsonl'),
    ])
  })

  it('a ticket a subagent created is its session ticket, each record read from its own offset', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const sources = recordSources(paths, { subRecords: subagentRecords })
    const { path, dir } = withSubagents(s, paths, filler('Delegating') + created('INT-30', { sessionId: s.nativeRef }), {
      'agent-a1.jsonl': created('INT-31', { sessionId: s.nativeRef }),
    })
    expect((await scanSessionTickets(db, sources, { now: () => NOW })).tickets).toBe(true)
    expect(ids('claude', s.nativeRef)).toEqual(['INT-30', 'INT-31'])
    const agent = join(dir, 'agent-a1.jsonl')
    expect(scansOf(db, 'ticket_scans', 'claude', s.nativeRef).map((x) => x.path)).toEqual([path, agent])

    // A second subagent, and more from the first: only what each gained is read.
    appendFileSync(agent, created('INT-32', { sessionId: s.nativeRef }))
    writeFileSync(join(dir, 'agent-b2.jsonl'), created('INT-33', { sessionId: s.nativeRef }))
    upsertExternalSession(db, { ...s, lastActivityAt: NOW + 500 })
    expect((await scanSessionTickets(db, sources, { now: () => NOW + 1000 })).tickets).toBe(true)
    expect(ids('claude', s.nativeRef)).toEqual(['INT-30', 'INT-31', 'INT-32', 'INT-33'])
    expect(scansOf(db, 'ticket_scans', 'claude', s.nativeRef).map((x) => x.scannedAt)).toEqual([NOW + 999, NOW + 999, NOW + 999])
  })

  it("a subagent's earlier ticket sorts before the parent's later one, though the parent record is read first", async () => {
    const paths = new Map<string, string>()
    const s = session()
    const sources = recordSources(paths, { subRecords: subagentRecords })
    withSubagents(s, paths, created('INT-41', { sessionId: s.nativeRef, at: NOW - 60_000 }), {
      'agent-a1.jsonl': created('INT-40', { sessionId: s.nativeRef, at: NOW - 600_000 }),
    })
    await scanSessionTickets(db, sources, { now: () => NOW })
    expect(ids('claude', s.nativeRef)).toEqual(['INT-40', 'INT-41'])
  })

  it('a subagent listing that fails is logged, the parent still read, and the subagent offsets kept', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const first = created('INT-50', { sessionId: s.nativeRef })
    const { path, dir } = withSubagents(s, paths, filler('Delegating'), { 'agent-a1.jsonl': first })
    const agent = join(dir, 'agent-a1.jsonl')
    await scanSessionTickets(db, recordSources(paths, { subRecords: subagentRecords }), { now: () => NOW })
    expect(scanOf(s.nativeRef, agent)).toMatchObject({ scannedTo: Buffer.byteLength(first) })

    appendFileSync(path, created('INT-51', { sessionId: s.nativeRef }))
    upsertExternalSession(db, { ...s, lastActivityAt: NOW + 500 })
    const failing = recordSources(paths, {
      subRecords: async () => {
        throw new Error('EMFILE: too many open files')
      },
    })
    expect((await scanSessionTickets(db, failing, { now: () => NOW + 1000, log: (m) => logs.push(m) })).tickets).toBe(true)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatch(new RegExp(`${s.nativeRef}.*EMFILE`))
    expect(ids('claude', s.nativeRef)).toEqual(['INT-50', 'INT-51'])
    // Its offset kept, but marked read at this pass, so the session waits for new activity.
    expect(scanOf(s.nativeRef, agent)).toEqual({ path: agent, scannedTo: Buffer.byteLength(first), scannedAt: NOW + 999 })
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW + 1000)).toEqual([])
    // A listing that keeps failing neither puts the session back in line nor logs again while it stays quiet.
    for (let i = 1; i <= 3; i++) await scanSessionTickets(db, failing, { now: () => NOW + 1000 + i * 1000, log: (m) => logs.push(m) })
    expect(logs).toHaveLength(1)

    // Listed again, the subagent record is read on from where it was, not from its start.
    writeFileSync(agent, created('INT-59', { sessionId: s.nativeRef }).slice(0, Buffer.byteLength(first)))
    expect(Buffer.byteLength(readFileSync(agent))).toBe(Buffer.byteLength(first))
    appendFileSync(agent, created('INT-52', { sessionId: s.nativeRef }))
    upsertExternalSession(db, { ...s, lastActivityAt: NOW + 1500 })
    await scanSessionTickets(db, recordSources(paths, { subRecords: subagentRecords }), { now: () => NOW + 2000 })
    expect(ids('claude', s.nativeRef)).toEqual(['INT-50', 'INT-51', 'INT-52'])
  })

  it('a background subagent writing while the parent is idle is read while the session has jobs running, and not after', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const sources = recordSources(paths, { subRecords: subagentRecords })
    const { dir } = withSubagents(s, paths, filler('Delegating in the background'), { 'agent-a1.jsonl': filler('Starting') })
    await scanSessionTickets(db, sources, { now: () => NOW })
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([])

    // The subagent files a ticket; the parent transcript (and so the session's activity) does not move.
    appendFileSync(join(dir, 'agent-a1.jsonl'), created('INT-60', { sessionId: s.nativeRef }))
    // With no jobs running and no new activity, it is not read.
    await scanSessionTickets(db, sources, { now: () => NOW + 1000 })
    expect(ids('claude', s.nativeRef)).toEqual([])

    // The parent record was last written when the session was last active, before the scan.
    const jobs = JSON.stringify([{ id: 'a1', kind: 'agent', description: 'File the tickets' }])
    db.prepare('UPDATE external_sessions SET background_job_list = ?, record_activity_at = ? WHERE native_ref = ?').run(jobs, s.lastActivityAt, s.nativeRef)
    expect((await scanSessionTickets(db, sources, { now: () => NOW + 2000 })).tickets).toBe(true)
    expect(ids('claude', s.nativeRef)).toEqual(['INT-60'])

    // Jobs whose process is known gone no longer count; jobs ended clear the list.
    db.prepare('UPDATE external_sessions SET desktop_running = 0 WHERE native_ref = ?').run(s.nativeRef)
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([])
    // Unless Orbit drives it: its jobs run in Orbit's own process.
    db.prepare('UPDATE external_sessions SET driven_at = ? WHERE native_ref = ?').run(NOW, s.nativeRef)
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([{ provider: 'claude', nativeRef: s.nativeRef }])
    // Nor once the record has gone unwritten past the staleness cutoff (liveBackgroundJobs).
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], s.lastActivityAt + BACKGROUND_STALE_AFTER_MS)).toEqual([])
    db.prepare('UPDATE external_sessions SET background_job_list = NULL WHERE native_ref = ?').run(s.nativeRef)
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([])
  })

  it('a pass reads no more than its budget across records: several subagent records are taken over several passes', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const other = session({ lastActivityAt: NOW - 120_000 })
    const sources = recordSources(paths, { subRecords: subagentRecords })
    const agents = Object.fromEntries(['a', 'b', 'c', 'd'].map((x, i) => [`agent-${x}.jsonl`, created(`INT-7${i}`, { sessionId: s.nativeRef })]))
    const sizes = Object.values(agents).map((text) => Buffer.byteLength(text))
    const budget = Math.max(...sizes)
    const head = filler('Delegating')
    withSubagents(s, paths, head, agents)
    add(other, created('INT-79'), paths)

    const readTo = () =>
      [s.nativeRef, other.nativeRef].flatMap((ref) => scansOf(db, 'ticket_scans', 'claude', ref)).reduce((sum, x) => sum + x.scannedTo, 0)
    let before = 0
    let passes = 0
    while (ids('claude', s.nativeRef).length < 4 || ids('claude', other.nativeRef).length < 1) {
      await scanSessionTickets(db, sources, { now: () => NOW + passes, readBytes: budget, passBytes: budget })
      const after = readTo()
      // Each pass stops once it has read the budget: at most the budget plus the one read that crossed it.
      expect(after - before).toBeLessThanOrEqual(2 * budget)
      expect(after).toBeGreaterThan(before)
      before = after
      expect(++passes).toBeLessThan(10)
    }
    // Neither the head and the first agent, nor the other session, fit one pass with the rest.
    expect(passes).toBeGreaterThanOrEqual(4)
    expect(ids('claude', s.nativeRef)).toEqual(['INT-70', 'INT-71', 'INT-72', 'INT-73'])
    expect(ids('claude', other.nativeRef)).toEqual(['INT-79'])
    expect(before).toBe(Buffer.byteLength(head) + sizes.reduce((a, b) => a + b, 0) + Buffer.byteLength(created('INT-79')))
  })

  it('a subagent record held before a waiting call keeps its session a candidate', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const sources = recordSources(paths, { subRecords: subagentRecords })
    const { dir } = withSubagents(s, paths, filler('Delegating'), { 'agent-a1.jsonl': callLine('INT-34', { at: NOW - 10_000 }) })
    await scanSessionTickets(db, sources, { now: () => NOW })
    expect(scanCandidates(db, 'ticket_scans', 10, ['claude'], NOW)).toEqual([{ provider: 'claude', nativeRef: s.nativeRef }])
    appendFileSync(join(dir, 'agent-a1.jsonl'), resultLine('INT-34', { at: NOW }))
    await scanSessionTickets(db, sources, { now: () => NOW + 5_000 })
    expect(ids('claude', s.nativeRef)).toEqual(['INT-34'])
  })
})

describe('board rows', () => {
  it('carry the tickets a session created, in creation order', async () => {
    const paths = new Map<string, string>()
    const s = session()
    add(s, created('INT-2548') + created('INT-2549'), paths)
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW })
    const row = outsideRows(db, root, recordSources(paths)).find((r) => r.title === s.title)
    expect(row?.tickets?.map((t) => [t.id, t.status, t.url])).toEqual([
      ['INT-2548', 'Backlog', 'https://linear.app/sectionai/issue/INT-2548/ticket'],
      ['INT-2549', 'Backlog', 'https://linear.app/sectionai/issue/INT-2549/ticket'],
    ])
    const plain = session()
    upsertExternalSession(db, plain)
    expect(outsideRows(db, root, recordSources(paths)).find((r) => r.id !== row?.id)?.tickets).toBeUndefined()
  })
})

describe('cloud routines', () => {
  /** A RemoteTrigger list call and its result, `msAgo` before NOW, showing the routine named `name`. */
  const listed = (useId: string, name: string, msAgo: number): string =>
    triggerCall(useId, { action: 'list' }, new Date(NOW - msAgo - 1000).toISOString()) +
    '\n' +
    triggerResult(useId, http(listBody([trigger({ name })])), new Date(NOW - msAgo).toISOString()) +
    '\n'

  it('reports a routine change apart from tickets, and keeps the newest result across sessions whatever their read order', async () => {
    const paths = new Map<string, string>()
    // Read first (most recently active), but its result is the older one.
    const first = session({ lastActivityAt: NOW - 1_000 })
    add(first, created('INT-2548') + listed('toolu_old', 'Older name', 600_000), paths)
    const second = session({ lastActivityAt: NOW - 120_000 })
    add(second, listed('toolu_new', 'Newer name', 300_000), paths)
    expect(await scanSessionTickets(db, recordSources(paths), { now: () => NOW })).toEqual({ tickets: true, routines: true, artifacts: false })
    expect(storedRoutines(db).map((r) => [r.id, r.name, r.seenAt])).toEqual([[TRIGGER_ID, 'Newer name', NOW - 300_000]])

    // A session read later with a still older result changes nothing.
    const third = session({ lastActivityAt: NOW + 500 })
    add(third, listed('toolu_oldest', 'Oldest name', 900_000), paths)
    expect(await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 1_000 })).toEqual({ tickets: false, routines: false, artifacts: false })
    expect(storedRoutines(db).map((r) => r.name)).toEqual(['Newer name'])
  })

  it('reads a list_runs result whose call was cut from it on the next pass', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const call = triggerCall('toolu_r', { action: 'list_runs', trigger_id: TRIGGER_ID }, new Date(NOW - 5_000).toISOString()) + '\n'
    const path = add(s, listed('toolu_l', 'Nightly dependency audit', 10_000) + call, paths)
    expect(await scanSessionTickets(db, recordSources(paths), { now: () => NOW })).toEqual({ tickets: false, routines: true, artifacts: false })
    // The call waits for its result, so the next read starts at it.
    expect(scanOf(s.nativeRef, path)?.scannedTo).toBe(Buffer.byteLength(readFileSync(path, 'utf8')) - Buffer.byteLength(call))
    appendFileSync(path, triggerResult('toolu_r', http(listRunsBody([run()])), new Date(NOW - 4_000).toISOString()) + '\n')
    upsertExternalSession(db, { ...s, lastActivityAt: NOW + 2_000 })
    expect(await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 3_000 })).toEqual({ tickets: false, routines: true, artifacts: false })
    expect(storedRoutines(db)[0].runs.map((r) => r.id)).toEqual([run().id])
  })
})

describe('Claude artifacts', () => {
  it('reports an artifact publish apart from tickets and routines, credited to the session', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const at = (ms: number) => new Date(NOW - ms).toISOString()
    add(
      s,
      artifactUse('toolu_a', 'Artifact', { action: 'publish', title: 'Board brief' }, at(5_000), s.nativeRef) +
        '\n' +
        artifactResult('toolu_a', `Created a new Artifact at ${PAGE} (version 1)`, at(4_000), s.nativeRef) +
        '\n',
      paths,
    )
    expect(await scanSessionTickets(db, recordSources(paths), { now: () => NOW })).toEqual({ tickets: false, routines: false, artifacts: true })
    expect(storedArtifacts(db)).toEqual([{ url: PAGE, title: 'Board brief', publishedAt: NOW - 4_000, sessionId: s.nativeRef }])
    // Read again, nothing new.
    expect(await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 1_000 })).toEqual({ tickets: false, routines: false, artifacts: false })
  })

  it('a record a version 1 scan already read to its end shows its artifacts after the upgrade', async () => {
    const paths = new Map<string, string>()
    const s = session({ lastActivityAt: NOW - 60_000 })
    const at = (ms: number) => new Date(NOW - ms).toISOString()
    const path = add(
      s,
      artifactUse('toolu_a', 'Artifact', { action: 'publish', title: 'Board brief' }, at(5_000), s.nativeRef) +
        '\n' +
        artifactResult('toolu_a', `Created a new Artifact at ${PAGE} (version 1)`, at(4_000), s.nativeRef) +
        '\n',
      paths,
    )
    // Scanned to its end by a scan that did not read artifacts yet.
    setSetting(db, RECORD_SCAN_VERSION_KEY, '1')
    setScan(db, 'ticket_scans', 'claude', s.nativeRef, path, Buffer.byteLength(readFileSync(path, 'utf8')), NOW - 30_000)
    expect(RECORD_SCAN_VERSION).toBe(2)
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW })
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 1_000 })
    expect(storedArtifacts(db).map((a) => a.title)).toEqual(['Board brief'])
  })
})

describe('a new record scan version', () => {
  const size = (path: string) => Buffer.byteLength(readFileSync(path, 'utf8'))
  const codexScan = (ref: string) => scansOf(db, 'ticket_scans', 'codex', ref)[0]?.scannedTo

  it("reads again from the start only the records of Claude sessions active in the window, then never again", async () => {
    const paths = new Map<string, string>()
    const recent = session({ lastActivityAt: NOW - 60_000 })
    const recentPath = add(recent, created('INT-2548') + filler('later work'), paths)
    const idle = session({ lastActivityAt: NOW - RESCAN_ACTIVE_WITHIN_MS - 60_000 })
    const idlePath = add(idle, created('INT-2549'), paths)
    // A Codex session scanned to some offset: the new finds (RemoteTrigger routines) are only in Claude records, so it stays put.
    const codex = session({ provider: 'codex', lastActivityAt: NOW - 60_000 })
    upsertExternalSession(db, codex)
    setScan(db, 'ticket_scans', 'codex', codex.nativeRef, join(root, 'codex.jsonl'), 50, NOW - 30_000)
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW })
    expect([scanOf(recent.nativeRef, recentPath)?.scannedTo, scanOf(idle.nativeRef, idlePath)?.scannedTo]).toEqual([size(recentPath), size(idlePath)])

    // Scans made by an older scan: only the sessions active within the window go back to their start.
    setSetting(db, RECORD_SCAN_VERSION_KEY, String(RECORD_SCAN_VERSION - 1))
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 1_000, limit: 0 })
    expect(scanOf(recent.nativeRef, recentPath)?.scannedTo).toBe(0)
    expect(codexScan(codex.nativeRef)).toBe(50)
    expect(scanOf(idle.nativeRef, idlePath)?.scannedTo).toBe(size(idlePath))
    expect(getSetting(db, RECORD_SCAN_VERSION_KEY)).toBe(String(RECORD_SCAN_VERSION))

    // The next pass reads the recent record whole, and its ticket comes back once, as it was.
    disk.bytes = 0
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 2_000 })
    expect(disk.bytes).toBe(size(recentPath))
    expect(scanOf(recent.nativeRef, recentPath)?.scannedTo).toBe(size(recentPath))
    expect(ids('claude', recent.nativeRef)).toEqual(['INT-2548'])
    expect(ids('claude', idle.nativeRef)).toEqual(['INT-2549'])

    // Once stored, the version rewinds nothing again.
    setScan(db, 'ticket_scans', 'codex', codex.nativeRef, join(root, 'codex.jsonl'), 50, NOW + 3_000)
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 4_000, limit: 0 })
    expect(scanOf(recent.nativeRef, recentPath)?.scannedTo).toBe(size(recentPath))
    expect(codexScan(codex.nativeRef)).toBe(50)
  })

  it("never moves a ticket's state backwards when a record is read again from its start", async () => {
    const paths = new Map<string, string>()
    const s = session({ lastActivityAt: NOW - 60_000 })
    // Created in Backlog, then a later line in the same record moves it to Done.
    const moved = JSON.stringify({ ...JSON.parse(issue('INT-2548', 'Done', 'completed')), updatedAt: '2026-12-02T11:30:00.000Z' })
    const update =
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(NOW - 1_800_000).toISOString(),
        message: { content: [{ type: 'tool_use', id: 'toolu_move', name: 'mcp__claude_ai_Linear__save_issue', input: { id: 'INT-2548', state: 'Done' } }] },
      }) +
      '\n' +
      JSON.stringify({
        type: 'user',
        timestamp: new Date(NOW - 1_799_000).toISOString(),
        message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_move', content: [{ type: 'text', text: moved }] }] },
      }) +
      '\n'
    const path = add(s, created('INT-2548') + update, paths)
    const status = () => ticketsBySession(db).get(`claude:${s.nativeRef}`)?.map((t) => [t.id, t.status])
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW })
    expect(status()).toEqual([['INT-2548', 'Done']])

    // A new scan version reads the record again from 0: its creation line, read first, does not take the state back.
    setSetting(db, RECORD_SCAN_VERSION_KEY, String(RECORD_SCAN_VERSION - 1))
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 1_000, limit: 0 })
    expect(scanOf(s.nativeRef, path)?.scannedTo).toBe(0)
    expect(await scanSessionTickets(db, recordSources(paths), { now: () => NOW + 2_000 })).toEqual({ tickets: false, routines: false, artifacts: false })
    expect(scanOf(s.nativeRef, path)?.scannedTo).toBe(Buffer.byteLength(readFileSync(path, 'utf8')))
    expect(status()).toEqual([['INT-2548', 'Done']])
  })

  it('keeps every scan where it was when the stored version is the current one', async () => {
    const paths = new Map<string, string>()
    const recent = session({ lastActivityAt: NOW - 60_000 })
    const path = add(recent, created('INT-2548'), paths)
    setSetting(db, RECORD_SCAN_VERSION_KEY, String(RECORD_SCAN_VERSION))
    setScan(db, 'ticket_scans', 'claude', recent.nativeRef, path, 40, NOW - 30_000)
    await scanSessionTickets(db, recordSources(paths), { now: () => NOW, limit: 0 })
    expect(scanOf(recent.nativeRef, path)).toEqual({ path, scannedTo: 40, scannedAt: NOW - 30_000 })
  })
})
