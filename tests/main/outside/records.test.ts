import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { scanSessionUsage } from '../../../src/main/cost/scan'
import { compressedRequeueKey } from '../../../src/main/outside/sources/records'
import type { OutsideSession } from '../../../src/main/outside/sources/types'
import { COMPRESSED_SUFFIX } from '../../../src/main/outside/thread/tail'
import { costsBySession } from '../../../src/main/store/costs'
import { openDb } from '../../../src/main/store/db'
import { upsertExternalSession } from '../../../src/main/store/external'
import { scanCandidates, scansOf, type ScanTable, setScan } from '../../../src/main/store/scans'
import { getSetting, setSetting } from '../../../src/main/store/settings'
import { ticketsForSession } from '../../../src/main/store/tickets'
import { RECORD_SCAN_VERSION, RECORD_SCAN_VERSION_KEY, scanSessionTickets } from '../../../src/main/tickets/scan'
import { fakeSource, recordSessions, recordSources } from './fakeSources'

const NOW = Date.parse('2026-12-04T12:00:00.000Z')
let root: string
let db: DatabaseSync
let logs: string[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-records-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(join(root, 'orbit.db'))
  logs = []
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

it('shares activity between scans, reading only changed sessions of requested providers', () => {
  db.exec(`WITH RECURSIVE ids(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM ids WHERE i<2000)
    INSERT INTO runs (id,instruction,provider,status,native_ref,last_event_at)
    SELECT 'run-'||i,'example',CASE WHEN i%2 THEN 'claude' ELSE 'codex' END,'idle','ref-'||i,i FROM ids`)
  // Count inputs to the single-argument aggregate, leaving the scalar max(a,b) untouched.
  let rows = 0
  db.aggregate('max', {
    start: null,
    step: (value, next) => {
      rows++
      return value === null ? next : Math.max(Number(value), Number(next))
    },
  })
  const scan = (table: ScanTable) => scanCandidates(db, table, 1, ['claude'], NOW)
  const newest = [{ provider: 'claude', nativeRef: 'ref-1999' }]
  expect(scan('ticket_scans')).toEqual(newest)
  expect(scan('usage_scans')).toEqual(newest)
  expect(rows).toBe(1000)
  rows = 0
  scan('ticket_scans')
  scan('usage_scans')
  expect(rows).toBe(0)
  db.exec("UPDATE runs SET last_event_at=3000 WHERE id='run-1'")
  expect(scan('usage_scans')[0]?.nativeRef).toBe('ref-1')
  expect(scan('ticket_scans')[0]?.nativeRef).toBe('ref-1')
  expect(rows).toBe(1)
  db.exec("UPDATE runs SET native_ref='renamed' WHERE id='run-1'")
  expect(scan('usage_scans')[0]?.nativeRef).toBe('renamed')
  db.exec("DELETE FROM runs WHERE id='run-1'")
  expect(scan('ticket_scans')).toEqual(newest)
})

const session = recordSessions(NOW)

/** A Claude save_issue call for ticket `id` and its result, as two transcript lines. */
const ticketLines = (id: string): string =>
  [
    {
      type: 'assistant',
      timestamp: new Date(NOW - 3_600_000).toISOString(),
      message: { content: [{ type: 'tool_use', id: `toolu_${id}`, name: 'mcp__claude_ai_Linear__save_issue', input: { team: 'Example Team', title: `Ticket ${id}` } }] },
    },
    {
      type: 'user',
      timestamp: new Date(NOW - 3_599_000).toISOString(),
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: `toolu_${id}`,
            content: [{ type: 'text', text: JSON.stringify({ id, title: `Ticket ${id}`, url: `https://linear.app/example-workspace/issue/${id}/ticket`, status: 'Todo', statusType: 'unstarted' }) }],
          },
        ],
      },
    },
  ]
    .map((line) => JSON.stringify(line) + '\n')
    .join('')

/** One Claude assistant message line (made-up id) that used `output` tokens of a priced model. */
const usageLine = (n: number, output: number): string =>
  JSON.stringify({
    type: 'assistant',
    message: {
      id: `msg_${String(n).padStart(4, '0')}`,
      model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: `Step ${n}` }],
      usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: output },
    },
  }) + '\n'

const textLine = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Nothing filed or used' }] } }) + '\n'

/** Three tracked sessions, newest first (the order a pass takes them), each with its record holding `records[i]`. */
function threeSessions(records: [string, string, string]) {
  const paths = new Map<string, string>()
  const sessions = records.map((text, i) => {
    const s = session({ title: `Session ${i}`, lastActivityAt: NOW - (i + 1) * 1_000 })
    upsertExternalSession(db, s)
    const path = join(root, `${s.nativeRef}.jsonl`)
    writeFileSync(path, text)
    paths.set(s.nativeRef, path)
    return s
  })
  return { sessions: sessions as [OutsideSession, OutsideSession, OutsideSession], paths }
}

/** Every insert into `table` for `s` fails, as a commit that throws for that session alone. */
const failInserts = (table: string, s: OutsideSession) =>
  db.exec(`CREATE TEMP TRIGGER fail_insert BEFORE INSERT ON ${table} WHEN NEW.native_ref = '${s.nativeRef}'
           BEGIN SELECT RAISE(ABORT, 'placeholder store failure'); END`)

const candidates = (table: ScanTable, now: number) => scanCandidates(db, table, 20, ['claude'], now).map((c) => c.nativeRef)

describe('scanRecords: a session whose commit fails', () => {
  it('in the ticket scan, is logged and skipped: the session after it is read in the same pass, the one before keeps its change, and it is retried next pass', async () => {
    const { sessions, paths } = threeSessions([ticketLines('SAMPLE-5001'), ticketLines('SAMPLE-5002'), textLine])
    const [before, failing, after] = sessions
    failInserts('session_tickets', failing)
    const opts = { now: () => NOW, log: (m: string) => logs.push(m) }
    // The session before it changed, the one after did not: the pass still says something changed.
    expect(await scanSessionTickets(db, recordSources(paths), opts)).toEqual({ tickets: true, routines: false, artifacts: false })
    expect(ticketsForSession(db, 'claude', before.nativeRef).map((t) => t.id)).toEqual(['SAMPLE-5001'])
    expect(ticketsForSession(db, 'claude', failing.nativeRef)).toEqual([])
    expect(scansOf(db, 'ticket_scans', 'claude', after.nativeRef).map((s) => s.path)).toEqual([paths.get(after.nativeRef)])
    expect(logs).toEqual([expect.stringMatching(new RegExp(`^\\[orbit\\] reading tickets from claude session ${failing.nativeRef} failed: .*placeholder store failure`))])
    // Its scans are as they were (none): it stays a candidate, alone.
    expect(scansOf(db, 'ticket_scans', 'claude', failing.nativeRef)).toEqual([])
    expect(candidates('ticket_scans', NOW)).toEqual([failing.nativeRef])

    // Next pass, without it moving, its store works again: its record is read.
    db.exec('DROP TRIGGER fail_insert')
    expect(await scanSessionTickets(db, recordSources(paths), { ...opts, now: () => NOW + 10_000 })).toEqual({ tickets: true, routines: false, artifacts: false })
    expect(ticketsForSession(db, 'claude', failing.nativeRef).map((t) => t.id)).toEqual(['SAMPLE-5002'])
    expect(ticketsForSession(db, 'claude', before.nativeRef).map((t) => t.id)).toEqual(['SAMPLE-5001'])
    expect(candidates('ticket_scans', NOW + 10_000)).toEqual([])
    expect(logs).toHaveLength(1)
  })

  it('in the usage scan, is logged and skipped: the session after it is read in the same pass, the one before keeps its change, and it is retried next pass', async () => {
    const { sessions, paths } = threeSessions([usageLine(1, 1_000), usageLine(2, 2_000), textLine])
    const [before, failing, after] = sessions
    failInserts('record_usage', failing)
    const opts = { now: () => NOW, log: (m: string) => logs.push(m) }
    expect(await scanSessionUsage(db, recordSources(paths), opts)).toBe(true)
    // 1,000 output tokens at $15/M (Sonnet 4.5).
    expect(costsBySession(db).get(`claude:${before.nativeRef}`)).toEqual({ usd: expect.closeTo(0.015, 10), unpriced: [], partial: false })
    // Not read yet, so no cost: not a total of nothing.
    expect(costsBySession(db).get(`claude:${failing.nativeRef}`)).toBeUndefined()
    expect(scansOf(db, 'usage_scans', 'claude', after.nativeRef).map((s) => s.path)).toEqual([paths.get(after.nativeRef)])
    expect(logs).toEqual([expect.stringMatching(new RegExp(`^\\[orbit\\] reading usage from claude session ${failing.nativeRef} failed: .*placeholder store failure`))])
    expect(candidates('usage_scans', NOW)).toEqual([failing.nativeRef])

    db.exec('DROP TRIGGER fail_insert')
    expect(await scanSessionUsage(db, recordSources(paths), { ...opts, now: () => NOW + 10_000 })).toBe(true)
    expect(costsBySession(db).get(`claude:${failing.nativeRef}`)).toEqual({ usd: expect.closeTo(0.03, 10), unpriced: [], partial: false })
    expect(costsBySession(db).get(`claude:${before.nativeRef}`)?.usd).toBeCloseTo(0.015, 10)
    expect(candidates('usage_scans', NOW + 10_000)).toEqual([])
    expect(logs).toHaveLength(1)
  })

  it('in the usage scan, leaves a record cut short to be read again: its cost stays so far, never a total', async () => {
    const first = usageLine(1, 1_000)
    const s = session({ lastActivityAt: NOW - 1_000 })
    upsertExternalSession(db, s)
    const path = join(root, `${s.nativeRef}.jsonl`)
    writeFileSync(path, first + usageLine(2, 2_000))
    const sources = recordSources(new Map([[s.nativeRef, path]]))
    // One line per read: the first pass is cut short after the first line.
    const opts = { now: () => NOW, readBytes: Buffer.byteLength(first), log: (m: string) => logs.push(m) }
    expect(await scanSessionUsage(db, sources, opts)).toBe(true)
    const scans = scansOf(db, 'usage_scans', 'claude', s.nativeRef)
    expect(scans).toEqual([expect.objectContaining({ path, scannedTo: Buffer.byteLength(first), scannedAt: 0 })])
    failInserts('record_usage', s)
    expect(await scanSessionUsage(db, sources, opts)).toBe(false)
    expect(logs).toHaveLength(1)
    expect(scansOf(db, 'usage_scans', 'claude', s.nativeRef)).toEqual(scans)
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)).toEqual({ usd: expect.closeTo(0.015, 10), unpriced: [], partial: true })

    db.exec('DROP TRIGGER fail_insert')
    expect(await scanSessionUsage(db, sources, opts)).toBe(true)
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)).toEqual({ usd: expect.closeTo(0.045, 10), unpriced: [], partial: false })
  })
})

describe('scanRecords: a usage scan read over several passes', () => {
  it('keeps a subagent record still to be read again so far when the next listing fails, never a total', async () => {
    const first = usageLine(1, 1_000)
    const s = session({ lastActivityAt: NOW - 1_000 })
    upsertExternalSession(db, s)
    const own = join(root, `${s.nativeRef}.jsonl`)
    const sub = join(root, `${s.nativeRef}-agent.jsonl`)
    writeFileSync(own, first)
    writeFileSync(sub, usageLine(2, 1_000) + usageLine(3, 2_000))
    let listing: () => Promise<string[]> = async () => [sub]
    const sources = recordSources(new Map([[s.nativeRef, own]]), { subRecords: () => listing() })
    // One line per read: the subagent record is cut short after its first line.
    const opts = { now: () => NOW, readBytes: Buffer.byteLength(first), log: (m: string) => logs.push(m) }
    await scanSessionUsage(db, sources, opts)
    expect(scansOf(db, 'usage_scans', 'claude', s.nativeRef).find((x) => x.path === sub)?.scannedAt).toBe(0)
    listing = async () => {
      throw new Error('listing down')
    }
    await scanSessionUsage(db, sources, opts)
    expect(logs.some((m) => m.includes('listing down'))).toBe(true)
    expect(scansOf(db, 'usage_scans', 'claude', s.nativeRef).find((x) => x.path === sub)?.scannedAt).toBe(0)
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)?.partial).toBe(true)
  })

  it('says a session changed when its cost becomes final, though the last read used nothing', async () => {
    const first = usageLine(1, 1_000)
    const s = session({ lastActivityAt: NOW - 1_000 })
    upsertExternalSession(db, s)
    const path = join(root, `${s.nativeRef}.jsonl`)
    writeFileSync(path, first + textLine)
    const sources = recordSources(new Map([[s.nativeRef, path]]))
    // One line per read: the first pass is cut short after the line that used tokens.
    const opts = { now: () => NOW, readBytes: Buffer.byteLength(first) }
    expect(await scanSessionUsage(db, sources, opts)).toBe(true)
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)).toEqual({ usd: expect.closeTo(0.015, 10), unpriced: [], partial: true })
    // The rest used nothing, but the cost a card shows is no longer "so far".
    expect(await scanSessionUsage(db, sources, opts)).toBe(true)
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)).toEqual({ usd: expect.closeTo(0.015, 10), unpriced: [], partial: false })
    expect(await scanSessionUsage(db, sources, opts)).toBe(false)
  })

  it('says a session changed when its first scan finds no usage, as its cost is now a total of nothing', async () => {
    const s = session({ lastActivityAt: NOW - 1_000 })
    upsertExternalSession(db, s)
    const path = join(root, `${s.nativeRef}.jsonl`)
    writeFileSync(path, textLine)
    // And one with no record yet: its first scan marks it read, at no cost.
    const none = session({ lastActivityAt: NOW - 2_000 })
    upsertExternalSession(db, none)
    const sources = recordSources(new Map([[s.nativeRef, path]]))
    expect(await scanSessionUsage(db, sources, { now: () => NOW, limit: 1 })).toBe(true)
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)).toEqual({ usd: 0, unpriced: [], partial: false })
    expect(await scanSessionUsage(db, sources, { now: () => NOW, limit: 1 })).toBe(true)
    expect(costsBySession(db).get(`claude:${none.nativeRef}`)).toEqual({ usd: 0, unpriced: [], partial: false })
    // Read again with nothing new: nothing changed.
    upsertExternalSession(db, { ...s, lastActivityAt: NOW + 5_000 })
    upsertExternalSession(db, { ...none, lastActivityAt: NOW + 4_000 })
    expect(await scanSessionUsage(db, sources, { now: () => NOW + 10_000 })).toBe(false)
  })
})

describe('scanRecords: stopped', () => {
  it('reads no session once stopped, and stops between sessions, leaving the rest candidates as they were', async () => {
    const { sessions, paths } = threeSessions([usageLine(1, 1_000), usageLine(2, 2_000), usageLine(3, 3_000)])
    expect(await scanSessionUsage(db, recordSources(paths), { now: () => NOW, stopped: () => true })).toBe(false)
    expect(candidates('usage_scans', NOW)).toEqual(sessions.map((s) => s.nativeRef))
    // Stopped once the first session's record was found: none of it is written.
    let asked = 0
    const sources = recordSources(paths)
    const stopped = () => asked > 0
    const counting = sources.map((src) => ({ ...src, recordPath: async (ref: string) => (asked++, paths.get(ref) ?? null) }))
    expect(await scanSessionUsage(db, counting, { now: () => NOW, stopped })).toBe(false)
    expect(asked).toBe(1)
    expect(candidates('usage_scans', NOW)).toEqual(sessions.map((s) => s.nativeRef))
    expect(costsBySession(db).size).toBe(0)
  })
})

describe('scanRecords: a compressed record (a finished Codex rollout kept as .jsonl.zst)', () => {
  /** Session `s`'s only record, compressed, holding `text`. */
  const compressedRecord = (s: OutsideSession, text: string): string => {
    const path = join(root, `${s.nativeRef}.jsonl.zst`)
    writeFileSync(path, zstdCompressSync(Buffer.from(text)))
    return path
  }
  /** Sets the file at `path` as last written at `ms`. */
  const writtenAt = (path: string, ms: number): void => utimesSync(path, new Date(ms), new Date(ms))

  it('is read whole in one pass for usage, whatever the step, and never opened again once read through', async () => {
    const s = session({ lastActivityAt: NOW - 1_000 })
    upsertExternalSession(db, s)
    const first = usageLine(1, 1_000)
    const path = compressedRecord(s, first + usageLine(2, 2_000))
    const sources = recordSources(new Map([[s.nativeRef, path]]))
    // A step of one line: a plain record would take two passes, a compressed one is streamed to its end at once.
    const opts = { now: () => NOW, readBytes: Buffer.byteLength(first), log: (m: string) => logs.push(m) }
    expect(await scanSessionUsage(db, sources, opts)).toBe(true)
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)).toEqual({ usd: expect.closeTo(0.045, 10), unpriced: [], partial: false })
    expect(scansOf(db, 'usage_scans', 'claude', s.nativeRef)).toEqual([
      expect.objectContaining({ path, scannedTo: Buffer.byteLength(first + usageLine(2, 2_000)), scannedAt: expect.any(Number) }),
    ])
    // The session moves again: its compressed record, read through and not written since, is marked read without being
    // opened (were it opened, this would be logged as not zstd).
    upsertExternalSession(db, { ...s, lastActivityAt: NOW + 60_000 })
    writeFileSync(path, 'no longer zstd')
    writtenAt(path, NOW - 60_000)
    expect(await scanSessionUsage(db, sources, { ...opts, now: () => NOW + 120_000 })).toBe(false)
    expect(logs).toEqual([])
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)?.usd).toBeCloseTo(0.045, 10)
  })

  it('is read again from its start once its file is written after its scan, its usage replaced, not added to', async () => {
    const s = session({ lastActivityAt: NOW - 1_000 })
    upsertExternalSession(db, s)
    const path = compressedRecord(s, usageLine(1, 1_000))
    writtenAt(path, NOW - 60_000)
    const sources = recordSources(new Map([[s.nativeRef, path]]))
    await scanSessionUsage(db, sources, { now: () => NOW })
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)?.usd).toBeCloseTo(0.015, 10)
    // Compressed again, different from its start (the thread was taken up and finished again): read from where it was
    // read to, its first line would be missed and the old one kept.
    compressedRecord(s, usageLine(1, 3_000) + usageLine(2, 2_000))
    writtenAt(path, NOW + 30_000)
    upsertExternalSession(db, { ...s, lastActivityAt: NOW + 60_000 })
    expect(await scanSessionUsage(db, sources, { now: () => NOW + 120_000 })).toBe(true)
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)).toEqual({ usd: expect.closeTo(0.075, 10), unpriced: [], partial: false })
  })

  it('read through, stays read in a pass whose budget is spent before it, as nothing is left to read', async () => {
    const s = session({ lastActivityAt: NOW - 1_000 })
    upsertExternalSession(db, s)
    const own = join(root, `${s.nativeRef}.jsonl`)
    writeFileSync(own, usageLine(1, 1_000))
    const sub = compressedRecord(s, usageLine(2, 2_000))
    writtenAt(sub, NOW - 60_000)
    const sources = recordSources(new Map([[s.nativeRef, own]]), { subRecords: async () => [sub] })
    await scanSessionUsage(db, sources, { now: () => NOW })
    // The own record grows by a line, and the pass's budget is that line: spent once it is read.
    const more = usageLine(3, 1_000)
    appendFileSync(own, more)
    upsertExternalSession(db, { ...s, lastActivityAt: NOW + 60_000 })
    const tight = { now: () => NOW + 120_000, readBytes: Buffer.byteLength(more), passBytes: Buffer.byteLength(more) }
    await scanSessionUsage(db, sources, tight)
    expect(scansOf(db, 'usage_scans', 'claude', s.nativeRef).find((x) => x.path === sub)?.scannedAt).toBeGreaterThan(0)
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)).toEqual({ usd: expect.closeTo(0.06, 10), unpriced: [], partial: false })
  })

  it('is started whenever the pass has room for a step, as a plain read is, so a record read before it never starves it', async () => {
    const s = session({ lastActivityAt: NOW - 1_000 })
    upsertExternalSession(db, s)
    const first = usageLine(1, 1_000)
    const own = join(root, `${s.nativeRef}.jsonl`)
    writeFileSync(own, first)
    // Made-up noise that does not compress: the record is far larger, on disk and decompressed, than what the pass has
    // left after the own record, which is read first and grows by a step before every pass.
    const noise = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: randomBytes(4_096).toString('hex') }] } }) + '\n'
    const sub = compressedRecord(s, usageLine(2, 2_000) + noise)
    writtenAt(sub, NOW - 60_000)
    const step = Buffer.byteLength(first)
    expect(statSync(sub).size).toBeGreaterThan(step)
    const sources = recordSources(new Map([[s.nativeRef, own]]), { subRecords: async () => [sub] })
    const opts = (now: number) => ({ now: () => now, readBytes: step, passBytes: 2 * step })
    await scanSessionUsage(db, sources, opts(NOW))
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)).toEqual({ usd: expect.closeTo(0.045, 10), unpriced: [], partial: false })
    // The own record grows again: read first again, it leaves the compressed one, read through, as it was.
    appendFileSync(own, usageLine(3, 1_000))
    upsertExternalSession(db, { ...s, lastActivityAt: NOW + 60_000 })
    await scanSessionUsage(db, sources, opts(NOW + 120_000))
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)).toEqual({ usd: expect.closeTo(0.06, 10), unpriced: [], partial: false })
  })

  it('reads a last line with no newline, as the record is final, to the record\'s whole length, for usage and for tickets', async () => {
    const s = session({ lastActivityAt: NOW - 1_000 })
    upsertExternalSession(db, s)
    const usage = usageLine(1, 1_000) + usageLine(2, 2_000).trimEnd()
    const path = compressedRecord(s, usage)
    expect(await scanSessionUsage(db, recordSources(new Map([[s.nativeRef, path]])), { now: () => NOW })).toBe(true)
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)).toEqual({ usd: expect.closeTo(0.045, 10), unpriced: [], partial: false })
    expect(scansOf(db, 'usage_scans', 'claude', s.nativeRef)).toEqual([expect.objectContaining({ path, scannedTo: Buffer.byteLength(usage) })])

    const t = session({ lastActivityAt: NOW - 1_000 })
    upsertExternalSession(db, t)
    const tickets = ticketLines('SAMPLE-12002').trimEnd()
    const ticketPath = compressedRecord(t, tickets)
    await scanSessionTickets(db, recordSources(new Map([[t.nativeRef, ticketPath]])), { now: () => NOW })
    expect(ticketsForSession(db, 'claude', t.nativeRef).map((x) => x.id)).toEqual(['SAMPLE-12002'])
    expect(scansOf(db, 'ticket_scans', 'claude', t.nativeRef)).toEqual([expect.objectContaining({ path: ticketPath, scannedTo: Buffer.byteLength(tickets) })])
  })

  it('found compressed while the subagent listing fails, replaces the plain record kept before rather than counting beside it', async () => {
    const s = session({ lastActivityAt: NOW - 1_000 })
    upsertExternalSession(db, s)
    const own = join(root, `${s.nativeRef}.jsonl`)
    writeFileSync(own, usageLine(1, 1_000))
    const sub = join(root, `${s.nativeRef}-agent.jsonl`)
    writeFileSync(sub, usageLine(2, 2_000))
    let listing: () => Promise<string[]> = async () => [sub]
    const sources = recordSources(new Map([[s.nativeRef, own]]), { subRecords: () => listing() })
    await scanSessionUsage(db, sources, { now: () => NOW })
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)?.usd).toBeCloseTo(0.045, 10)
    // The thread finished: its own record is compressed (still listed by its plain path), and the listing fails.
    writeFileSync(own + COMPRESSED_SUFFIX, zstdCompressSync(Buffer.from(usageLine(1, 1_000))))
    rmSync(own)
    listing = async () => {
      throw new Error('listing down')
    }
    upsertExternalSession(db, { ...s, lastActivityAt: NOW + 60_000 })
    await scanSessionUsage(db, sources, { now: () => NOW + 120_000, log: (m: string) => logs.push(m) })
    expect(scansOf(db, 'usage_scans', 'claude', s.nativeRef).map((x) => x.path).sort()).toEqual([own + COMPRESSED_SUFFIX, sub].sort())
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)).toEqual({ usd: expect.closeTo(0.045, 10), unpriced: [], partial: false })
  })

  it('is read for a subagent Codex lists by its plain path once only the compressed file is left', async () => {
    const s = session({ lastActivityAt: NOW - 1_000 })
    upsertExternalSession(db, s)
    const own = join(root, `${s.nativeRef}.jsonl`)
    writeFileSync(own, textLine)
    const listed = join(root, `${s.nativeRef}-agent.jsonl`)
    writeFileSync(listed + COMPRESSED_SUFFIX, zstdCompressSync(Buffer.from(usageLine(1, 2_000))))
    const sources = recordSources(new Map([[s.nativeRef, own]]), { subRecords: async () => [listed] })
    expect(await scanSessionUsage(db, sources, { now: () => NOW, log: (m: string) => logs.push(m) })).toBe(true)
    expect(costsBySession(db).get(`claude:${s.nativeRef}`)).toEqual({ usd: expect.closeTo(0.03, 10), unpriced: [], partial: false })
    expect(scansOf(db, 'usage_scans', 'claude', s.nativeRef).map((x) => x.path).sort()).toEqual([listed + COMPRESSED_SUFFIX, own].sort())
    expect(logs).toEqual([])
  })

  it('asks whether the pass is stopped as it streams, so a quit ends a long read', async () => {
    // About 3 MB decompressed: several chunks.
    const text = usageLine(1, 1_000) + Array.from({ length: 3_000 }, () => textLine.replace('Nothing filed or used', 'z'.repeat(1_000))).join('')
    const asks = async (path: (s: OutsideSession) => string): Promise<number> => {
      const s = session({ lastActivityAt: NOW - 1_000 })
      upsertExternalSession(db, s)
      let asked = 0
      await scanSessionUsage(db, recordSources(new Map([[s.nativeRef, path(s)]])), { now: () => NOW, stopped: () => (asked++, false) })
      return asked
    }
    const plain = await asks((s) => {
      writeFileSync(join(root, `${s.nativeRef}.jsonl`), text)
      return join(root, `${s.nativeRef}.jsonl`)
    })
    expect(await asks((s) => compressedRecord(s, text))).toBeGreaterThanOrEqual(plain + 3)
  })

  it('is read for tickets too', async () => {
    const s = session({ lastActivityAt: NOW - 1_000 })
    upsertExternalSession(db, s)
    const path = compressedRecord(s, ticketLines('SAMPLE-12001'))
    const opts = { now: () => NOW, log: (m: string) => logs.push(m) }
    expect(await scanSessionTickets(db, recordSources(new Map([[s.nativeRef, path]])), opts)).toEqual({ tickets: true, routines: false, artifacts: false })
    expect(ticketsForSession(db, 'claude', s.nativeRef).map((t) => t.id)).toEqual(['SAMPLE-12001'])
  })

  it('is never held for tickets before a call still waiting at its end, as its result can no longer come', async () => {
    const s = session({ lastActivityAt: NOW - 1_000 })
    upsertExternalSession(db, s)
    // A save_issue call made a minute ago, its result never written: a plain record would hold it for PENDING_HOLD_MS.
    const call = JSON.stringify({
      type: 'assistant',
      timestamp: new Date(NOW - 60_000).toISOString(),
      message: { content: [{ type: 'tool_use', id: 'toolu_waiting', name: 'mcp__claude_ai_Linear__save_issue', input: { team: 'Example Team', title: 'Waiting' } }] },
    })
    const text = textLine + call + '\n'
    const path = compressedRecord(s, text)
    await scanSessionTickets(db, recordSources(new Map([[s.nativeRef, path]])), { now: () => NOW })
    expect(scansOf(db, 'ticket_scans', 'claude', s.nativeRef)).toEqual([
      expect.objectContaining({ path, scannedTo: Buffer.byteLength(text), scannedAt: expect.any(Number) }),
    ])
    expect(scansOf(db, 'ticket_scans', 'claude', s.nativeRef)[0]!.scannedAt).toBeGreaterThan(0)
  })
})

describe('scanRecords: Codex scans that found nothing before compressed records were read', () => {
  const tables: ScanTable[] = ['usage_scans', 'ticket_scans']
  const codexCandidates = (table: ScanTable, now: number) => scanCandidates(db, table, 20, ['codex'], now).map((c) => c.nativeRef)

  it('are read on the next pass without their sessions moving, once, and only Codex ones', async () => {
    const READ_AT = NOW - 1_000
    // The ticket scan's own rescan for new finds is done, so it puts back no Claude session either.
    setSetting(db, RECORD_SCAN_VERSION_KEY, String(RECORD_SCAN_VERSION))
    const codex = () => session({ provider: 'codex', lastActivityAt: NOW - 60_000 })
    // A session whose rollouts were all compressed: no record was found, so it has only the empty-path mark.
    const unfound = codex()
    upsertExternalSession(db, unfound)
    const rollout = join(root, `${unfound.nativeRef}.jsonl.zst`)
    writeFileSync(rollout, zstdCompressSync(Buffer.from(textLine)))
    // A session whose subagent was listed by a plain path that no longer existed: that record was read to nothing.
    const listed = codex()
    upsertExternalSession(db, listed)
    const own = join(root, `${listed.nativeRef}.jsonl`)
    writeFileSync(own, textLine)
    const sub = join(root, `${listed.nativeRef}-agent.jsonl`)
    writeFileSync(sub + COMPRESSED_SUFFIX, zstdCompressSync(Buffer.from(textLine + textLine)))
    // A session whose plain rollout was read part way, then compressed: its scan's path is gone, its offset past 0.
    const partRead = codex()
    upsertExternalSession(db, partRead)
    const partPlain = join(root, `${partRead.nativeRef}.jsonl`)
    writeFileSync(partPlain + COMPRESSED_SUFFIX, zstdCompressSync(Buffer.from(textLine + textLine)))
    // A Claude session with only the mark is left as it was.
    const claude = session({ lastActivityAt: NOW - 60_000 })
    upsertExternalSession(db, claude)
    for (const table of tables) {
      setScan(db, table, 'codex', unfound.nativeRef, '', 0, READ_AT)
      setScan(db, table, 'codex', listed.nativeRef, own, Buffer.byteLength(textLine), READ_AT)
      setScan(db, table, 'codex', listed.nativeRef, sub, 0, READ_AT)
      setScan(db, table, 'codex', partRead.nativeRef, partPlain, Buffer.byteLength(textLine), READ_AT)
      setScan(db, table, 'claude', claude.nativeRef, '', 0, READ_AT)
      expect(codexCandidates(table, NOW)).toEqual([])
      expect(candidates(table, NOW)).toEqual([])
    }
    const paths = new Map([
      [unfound.nativeRef, rollout],
      [listed.nativeRef, own],
      [partRead.nativeRef, partPlain + COMPRESSED_SUFFIX],
    ])
    const sources = [
      fakeSource('codex', { recordPath: async (ref) => paths.get(ref) ?? null, subRecords: async (_own, ref) => (ref === listed.nativeRef ? [sub] : []) }),
      ...recordSources(new Map()),
    ]
    const opts = { now: () => NOW, log: (m: string) => logs.push(m) }
    await scanSessionUsage(db, sources, opts)
    await scanSessionTickets(db, sources, opts)
    for (const table of tables) {
      expect(getSetting(db, compressedRequeueKey(table))).toBe('1')
      expect(scansOf(db, table, 'codex', unfound.nativeRef)).toEqual([expect.objectContaining({ path: rollout, scannedTo: Buffer.byteLength(textLine) })])
      expect(scansOf(db, table, 'codex', listed.nativeRef).map(({ path, scannedTo }) => [path, scannedTo])).toEqual([
        [own, Buffer.byteLength(textLine)],
        [sub + COMPRESSED_SUFFIX, 2 * Buffer.byteLength(textLine)],
      ])
      // Read again whole where it is now, the gone path forgotten.
      expect(scansOf(db, table, 'codex', partRead.nativeRef).map(({ path, scannedTo }) => [path, scannedTo])).toEqual([
        [partPlain + COMPRESSED_SUFFIX, 2 * Buffer.byteLength(textLine)],
      ])
      expect(scansOf(db, table, 'claude', claude.nativeRef)).toEqual([expect.objectContaining({ path: '', scannedAt: READ_AT })])
      expect(codexCandidates(table, NOW)).toEqual([])
    }
    expect(logs).toEqual([])

    // Once: a Codex session that finds nothing from now on keeps its mark, read, as any session does.
    const later = codex()
    upsertExternalSession(db, later)
    for (const table of tables) setScan(db, table, 'codex', later.nativeRef, '', 0, READ_AT)
    await scanSessionUsage(db, sources, { now: () => NOW + 10_000 })
    await scanSessionTickets(db, sources, { now: () => NOW + 10_000 })
    for (const table of tables) {
      expect(scansOf(db, table, 'codex', later.nativeRef)).toEqual([expect.objectContaining({ path: '', scannedAt: READ_AT })])
    }
  })
})
