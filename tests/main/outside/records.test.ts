import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { scanSessionUsage } from '../../../src/main/cost/scan'
import type { OutsideSession } from '../../../src/main/outside/sources/types'
import { costsBySession } from '../../../src/main/store/costs'
import { openDb } from '../../../src/main/store/db'
import { upsertExternalSession } from '../../../src/main/store/external'
import { scanCandidates, scansOf, type ScanTable } from '../../../src/main/store/scans'
import { ticketsForSession } from '../../../src/main/store/tickets'
import { scanSessionTickets } from '../../../src/main/tickets/scan'
import { recordSessions, recordSources } from './fakeSources'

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

const session = recordSessions(NOW)

/** A Claude save_issue call for ticket `id` and its result, as two transcript lines. */
const ticketLines = (id: string): string =>
  [
    {
      type: 'assistant',
      timestamp: new Date(NOW - 3_600_000).toISOString(),
      message: { content: [{ type: 'tool_use', id: `toolu_${id}`, name: 'mcp__claude_ai_Linear__save_issue', input: { team: 'Intelligence', title: `Ticket ${id}` } }] },
    },
    {
      type: 'user',
      timestamp: new Date(NOW - 3_599_000).toISOString(),
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: `toolu_${id}`,
            content: [{ type: 'text', text: JSON.stringify({ id, title: `Ticket ${id}`, url: `https://linear.app/sectionai/issue/${id}/ticket`, status: 'Todo', statusType: 'unstarted' }) }],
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
    const { sessions, paths } = threeSessions([ticketLines('INT-1'), ticketLines('INT-2'), textLine])
    const [before, failing, after] = sessions
    failInserts('session_tickets', failing)
    const opts = { now: () => NOW, log: (m: string) => logs.push(m) }
    // The session before it changed, the one after did not: the pass still says something changed.
    expect(await scanSessionTickets(db, recordSources(paths), opts)).toEqual({ tickets: true, routines: false, artifacts: false })
    expect(ticketsForSession(db, 'claude', before.nativeRef).map((t) => t.id)).toEqual(['INT-1'])
    expect(ticketsForSession(db, 'claude', failing.nativeRef)).toEqual([])
    expect(scansOf(db, 'ticket_scans', 'claude', after.nativeRef).map((s) => s.path)).toEqual([paths.get(after.nativeRef)])
    expect(logs).toEqual([expect.stringMatching(new RegExp(`^\\[orbit\\] reading tickets from claude session ${failing.nativeRef} failed: .*placeholder store failure`))])
    // Its scans are as they were (none): it stays a candidate, alone.
    expect(scansOf(db, 'ticket_scans', 'claude', failing.nativeRef)).toEqual([])
    expect(candidates('ticket_scans', NOW)).toEqual([failing.nativeRef])

    // Next pass, without it moving, its store works again: its record is read.
    db.exec('DROP TRIGGER fail_insert')
    expect(await scanSessionTickets(db, recordSources(paths), { ...opts, now: () => NOW + 10_000 })).toEqual({ tickets: true, routines: false, artifacts: false })
    expect(ticketsForSession(db, 'claude', failing.nativeRef).map((t) => t.id)).toEqual(['INT-2'])
    expect(ticketsForSession(db, 'claude', before.nativeRef).map((t) => t.id)).toEqual(['INT-1'])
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
