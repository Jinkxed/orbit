import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { scanSessionUsage } from '../../../src/main/cost/scan'
import { runRows, outsideRows } from '../../../src/main/outside/file'
import { subagentRecords } from '../../../src/main/outside/sources/claude'
import type { OutsideSession } from '../../../src/main/outside/sources/types'
import { markTurnsRead, upsertOutsideTurns } from '../../../src/main/store/agentTurns'
import { copilotSource } from '../../../src/main/outside/sources/copilot'
import { costOfSession, costsBySession, rowCost } from '../../../src/main/store/costs'
import { openDb } from '../../../src/main/store/db'
import { upsertExternalSession } from '../../../src/main/store/external'
import { createRun } from '../../../src/main/store/runs'
import { scanCandidates, scansOf, type SessionRef } from '../../../src/main/store/scans'
import { recordSessions, recordSources } from '../outside/fakeSources'

const NOW = Date.parse('2026-12-04T12:00:00.000Z')
let root: string
let db: DatabaseSync
let logs: string[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-usage-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(join(root, 'orbit.db'))
  logs = []
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** A model the price table prices. */
const MODEL = 'claude-sonnet-4-5'

const session = recordSessions(NOW)

/**
 * One line of a Claude assistant message (made-up ids), as a transcript writes one per content block: every block's
 * line carries the message's id and its usage.
 */
const message = (n: number, input: number, output: number, block = 'text'): string =>
  JSON.stringify({
    type: 'assistant',
    requestId: `req_${String(n).padStart(4, '0')}`,
    timestamp: new Date(NOW - 3_600_000 + n * 1_000).toISOString(),
    message: {
      id: `msg_${String(n).padStart(4, '0')}`,
      type: 'message',
      role: 'assistant',
      model: MODEL,
      content: [block === 'text' ? { type: 'text', text: `Step ${n}` } : { type: 'thinking', thinking: `Thinking ${n}` }],
      usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: output },
    },
  }) + '\n'

const userLine = (text: string): string => JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n'

const add = (s: OutsideSession, record: string, paths: Map<string, string>): string => {
  upsertExternalSession(db, s)
  const path = join(root, `${s.nativeRef}.jsonl`)
  writeFileSync(path, record)
  paths.set(s.nativeRef, path)
  return path
}

/** The session moved since it was read: a later write to its record. */
const moved = (s: OutsideSession, at: number) => upsertExternalSession(db, { ...s, lastActivityAt: at })

/** What the store holds as the session's tokens, summed over its records. */
const used = (ref: string) =>
  db.prepare('SELECT coalesce(sum(input), 0) AS input, coalesce(sum(output), 0) AS output FROM record_usage WHERE native_ref = ?').get(ref) as {
    input: number
    output: number
  }

const bytes = (...parts: string[]) => Buffer.byteLength(parts.join(''))

describe('scanSessionUsage', () => {
  it('bounds prefix verification across passes and resumes the unchanged journal without recounting', async () => {
    const ref = 'aaaaaaaa-0000-4000-8000-000000000201'
    const dir = join(root, 'session-state', ref)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'events.jsonl')
    const source = copilotSource({ home: root, readHistory: async () => null })
    const session = { provider: 'copilot' as const, nativeRef: ref }
    const header = JSON.stringify({ type: 'session.start', data: { version: 1, sessionId: ref } }) + '\n'
    const receipt = (sequence: number) => JSON.stringify({ type: 'session.usage_record', data: { usage: {
      accounting: { sequence, sourceSessionId: ref }, inputTokens: 4,
    } } }) + '\n'
    const record = header + receipt(1) + userLine('x'.repeat(900))
    writeFileSync(path, record)
    await scanSessionUsage(db, [source], { sessions: [session] })
    appendFileSync(path, receipt(2))
    const step = 512
    const scan = () => scanSessionUsage(db, [source], { sessions: [session], readBytes: step, passBytes: step })
    const cost = () => rowCost(costsBySession(db), 'copilot', ref)
    for (let offset = 0; offset < bytes(record); offset += step) {
      await scan()
      expect(cost()).toMatchObject({ partial: true, copilot: { inputTokens: 4 } })
      expect(scansOf(db, 'usage_scans', 'copilot', ref)[0]?.scannedTo).toBe(bytes(record))
    }
    await scan()
    expect(cost()).toMatchObject({ partial: false, copilot: { inputTokens: 8 } })

    // The newest large journal cannot spend the automatic pass's entire budget.
    const run = createRun(db, { instruction: 'Test', provider: session.provider, model: 'm', effort: null, permissionProfile: 'auto', folder: root })
    db.prepare('UPDATE runs SET native_ref = ?, last_event_at = ? WHERE id = ?').run(ref, Date.now() + 1000, run.id)
    appendFileSync(path, receipt(3))
    const paths = new Map<string, string>()
    const older = recordSessions(NOW)({ lastActivityAt: NOW })
    add(older, message(1, 32, 4), paths)
    await scanSessionUsage(db, [source, ...recordSources(paths).filter(s => s.provider !== 'copilot')],
      { readBytes: step, passBytes: step * 2 })
    expect(cost()?.partial).toBe(true)
    expect(used(older.nativeRef)).toEqual({ input: 32, output: 4 })
  })

  it('stores a Copilot session once, resumes at the saved offset, and replaces rewritten records', async () => {
    const ref = 'aaaaaaaa-0000-4000-8000-000000000201'
    const dir = join(root, 'session-state', ref)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'events.jsonl')
    const source = copilotSource({ home: root, readHistory: async () => null })
    const header = JSON.stringify({ type: 'session.start', data: { version: 1, sessionId: ref } }) + '\n'
    const line = (sequence: number, inputTokens: number) => JSON.stringify({ type: 'session.usage_record', data: { usage: {
      accounting: { sourceSessionId: ref, sequence }, model: 'example', inputTokens, outputTokens: 7,
    } } }) + '\n'
    const first = header + line(1, 400)
    writeFileSync(path, first)
    const target = { provider: 'copilot' as const, nativeRef: ref }
    const run = createRun(db, { instruction: 'Test', provider: target.provider, model: 'm', effort: null, permissionProfile: 'auto', folder: root })
    db.prepare('UPDATE runs SET native_ref = ? WHERE id = ?').run(ref, run.id)
    const updated: SessionRef[] = []
    const scan = () => scanSessionUsage(db, [source], { sessions: [target], updated })
    expect(await scanSessionUsage(db, [source], { updated })).toBe(true)
    expect(updated).toEqual([target])
    const card = () => rowCost(costsBySession(db), 'copilot', ref)
    expect(card()).toEqual({ usd: 0, unpriced: [], partial: false, copilot: { inputTokens: 400, outputTokens: 7 } })
    expect(await scan()).toBe(false)
    expect(scansOf(db, 'usage_scans', 'copilot', ref)[0]?.scannedTo).toBe(bytes(first))
    const before = costsBySession(db)
    appendFileSync(path, userLine('Nothing to count'))
    expect(await scan()).toBe(false)
    expect(costsBySession(db)).toBe(before)
    appendFileSync(path, line(1, 400) + line(2, 10))
    expect(await scan()).toBe(true)
    expect(rowCost(costOfSession(db, 'copilot', ref), 'copilot', ref)?.copilot).toEqual({ inputTokens: 410, outputTokens: 14 })
    expect(card()?.copilot?.inputTokens).toBe(410)
    writeFileSync(path, header + line(1, 130))
    expect(await scan()).toBe(true)
    expect(card()?.copilot?.inputTokens).toBe(130)
    writeFileSync(path + '.replacement', header + line(1, 140))
    renameSync(path + '.replacement', path)
    expect(await scan()).toBe(true)
    expect(card()?.copilot?.inputTokens).toBe(140)
    writeFileSync(path + '.replacement', header + line(1, 140))
    renameSync(path + '.replacement', path)
    expect(await scan()).toBe(false)
    expect(updated).toHaveLength(4)
    writeFileSync(path, header + line(1, 100) + userLine('Longer after rewrite'))
    expect(await scan()).toBe(true)
    expect(card()?.copilot?.inputTokens).toBe(100)
    writeFileSync(path, header)
    expect(await scan()).toBe(true)
    expect(updated).toHaveLength(6)
    expect(card()?.copilot).toBeUndefined()
    // The journal changes into a symlink after discovery, before the reader opens it.
    const outside = join(root, 'other.jsonl')
    writeFileSync(outside, first)
    const lookup = source.recordLookup!()
    source.recordLookup = () => ({ ...lookup, find: async id => {
      const found = await lookup.find(id)
      renameSync(path, path + '.original')
      symlinkSync(outside, path)
      return found
    } })
    const failed: string[] = []
    await scanSessionUsage(db, [source], { sessions: [target], failed: why => failed.push(why), log: () => {} })
    expect(failed).toHaveLength(1)
    expect(card()?.copilot).toBeUndefined()
  })

  it('reads only what the record gained since the last pass, counting each request once', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const first = userLine('Tidy it') + message(1, 100, 10) + message(2, 200, 20)
    const path = add(s, first, paths)
    expect(await scanSessionUsage(db, recordSources(paths), { now: () => NOW })).toBe(true)
    expect(used(s.nativeRef)).toEqual({ input: 300, output: 30 })
    expect(scansOf(db, 'usage_scans', 'claude', s.nativeRef)).toMatchObject([{ path, scannedTo: bytes(first), scannedAt: NOW - 1 }])

    appendFileSync(path, message(3, 400, 40))
    moved(s, NOW + 500)
    expect(await scanSessionUsage(db, recordSources(paths), { now: () => NOW + 1_000 })).toBe(true)
    expect(used(s.nativeRef)).toEqual({ input: 700, output: 70 })

    // Moved, but nothing new in the record: read to its end already, nothing added.
    moved(s, NOW + 1_500)
    expect(await scanSessionUsage(db, recordSources(paths), { now: () => NOW + 2_000 })).toBe(false)
    expect(used(s.nativeRef)).toEqual({ input: 700, output: 70 })
  })

  it('publishes late coverage once even if the managed turn already supplied its final tokens', async () => {
    const paths = new Map<string, string>()
    const s = session({ lastActivityAt: NOW })
    add(s, message(1, 100, 10), paths)
    const run = createRun(db, { instruction: 'Tidy it', provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: root })
    db.prepare('UPDATE runs SET native_ref = ?, last_event_at = ?, started_at = ? WHERE id = ?').run(s.nativeRef, NOW, NOW - 1000, run.id)
    db.prepare("INSERT INTO managed_runs (agent_id, binding) VALUES ('a', '{}')").run()
    db.prepare(`INSERT INTO managed_attempts (id, agent_id, folder, at, trigger, outcome, run_id, after_seq)
      VALUES ('one', 'a', '/tmp', ?, 'manual', 'completed', ?, 1)`).run(NOW - 1000, run.id)
    const sources = recordSources(paths)
    await scanSessionUsage(db, sources, { now: () => NOW + 500 })
    upsertOutsideTurns(db, 'claude', s.nativeRef, [{ startedAt: NOW - 1000, endedAt: NOW }])
    markTurnsRead(db, 'claude', s.nativeRef, NOW)
    const updated: SessionRef[] = []
    const ref = { provider: 'claude' as const, nativeRef: s.nativeRef }
    for (const next of [NOW + 1000, NOW + 2000]) {
      await scanSessionUsage(db, sources, { now: () => next, sessions: [ref], updated })
    }
    expect(updated).toEqual([ref])
  })

  it('counts a message whose lines straddle two reads once', async () => {
    const paths = new Map<string, string>()
    const s = session()
    // One message, two content blocks: two lines with the same id and usage, cut apart by the step.
    const head = message(1, 100, 10, 'thinking')
    const tail = message(1, 100, 10)
    const record = head + tail + message(2, 200, 20)
    add(s, record, paths)
    const step = Math.max(bytes(head), bytes(tail))
    expect(step).toBeLessThan(bytes(head, tail))
    let passes = 0
    while ((scansOf(db, 'usage_scans', 'claude', s.nativeRef)[0]?.scannedTo ?? 0) < bytes(record)) {
      await scanSessionUsage(db, recordSources(paths), { now: () => NOW + passes * 1_000, readBytes: step, passBytes: step })
      expect(++passes).toBeLessThan(10)
    }
    expect(passes).toBeGreaterThanOrEqual(2)
    expect(used(s.nativeRef)).toEqual({ input: 300, output: 30 })
  })

  it('leaves a line still being written for the next pass', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const done = message(1, 100, 10)
    const writing = message(2, 200, 20)
    const path = add(s, done + writing.slice(0, 60), paths)
    await scanSessionUsage(db, recordSources(paths), { now: () => NOW })
    expect(used(s.nativeRef)).toEqual({ input: 100, output: 10 })
    expect(scansOf(db, 'usage_scans', 'claude', s.nativeRef)[0]?.scannedTo).toBe(bytes(done))

    appendFileSync(path, writing.slice(60))
    moved(s, NOW + 500)
    expect(await scanSessionUsage(db, recordSources(paths), { now: () => NOW + 1_000 })).toBe(true)
    expect(used(s.nativeRef)).toEqual({ input: 300, output: 30 })
  })

  it('reads a replaced (shrunk) record from its start, without counting what the old one used', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const path = add(s, message(1, 100, 10) + message(2, 200, 20) + message(3, 300, 30), paths)
    await scanSessionUsage(db, recordSources(paths), { now: () => NOW })
    expect(used(s.nativeRef)).toEqual({ input: 600, output: 60 })

    writeFileSync(path, message(4, 1_000, 5))
    moved(s, NOW + 500)
    expect(await scanSessionUsage(db, recordSources(paths), { now: () => NOW + 1_000 })).toBe(true)
    expect(used(s.nativeRef)).toEqual({ input: 1_000, output: 5 })
    expect(scansOf(db, 'usage_scans', 'claude', s.nativeRef)[0]?.scannedTo).toBe(bytes(message(4, 1_000, 5)))
  })

  it('reads a record whose scan was lost from its start once, never adding it twice', async () => {
    const paths = new Map<string, string>()
    const s = session()
    add(s, message(1, 100, 10), paths)
    await scanSessionUsage(db, recordSources(paths), { now: () => NOW })
    // Its offset gone (as a pruned session's is), its usage goes with it: the record reads as seen first.
    db.prepare('DELETE FROM usage_scans WHERE native_ref = ?').run(s.nativeRef)
    expect(used(s.nativeRef)).toEqual({ input: 0, output: 0 })
    expect(scanCandidates(db, 'usage_scans', 10, ['claude'], NOW)).toEqual([{ provider: 'claude', nativeRef: s.nativeRef }])
    await scanSessionUsage(db, recordSources(paths), { now: () => NOW + 1_000 })
    expect(used(s.nativeRef)).toEqual({ input: 100, output: 10 })
  })

  it('defers the sessions a pass has no budget left for, and reads them next pass', async () => {
    const paths = new Map<string, string>()
    const newer = session({ lastActivityAt: NOW - 1_000 })
    const older = session({ lastActivityAt: NOW - 2_000 })
    const record = message(1, 100, 10)
    add(newer, record, paths)
    add(older, message(2, 200, 20), paths)
    const budget = bytes(record)
    await scanSessionUsage(db, recordSources(paths), { now: () => NOW, readBytes: budget, passBytes: budget })
    expect(used(newer.nativeRef)).toEqual({ input: 100, output: 10 })
    expect(used(older.nativeRef)).toEqual({ input: 0, output: 0 })
    expect(scansOf(db, 'usage_scans', 'claude', older.nativeRef)).toEqual([])
    expect(scanCandidates(db, 'usage_scans', 10, ['claude'], NOW)).toEqual([{ provider: 'claude', nativeRef: older.nativeRef }])

    await scanSessionUsage(db, recordSources(paths), { now: () => NOW + 1_000, readBytes: budget, passBytes: budget })
    expect(used(older.nativeRef)).toEqual({ input: 200, output: 20 })
  })

  it('reads the sessions named, however long since they moved, leaving each record past the budget to be read again', async () => {
    const paths = new Map<string, string>()
    const a = session({ lastActivityAt: NOW - 2_000 })
    const b = session({ lastActivityAt: NOW - 1_000 })
    const idle = session({ lastActivityAt: NOW - 500 })
    const first = message(1, 100, 10)
    add(a, first, paths)
    const bPath = add(b, message(2, 200, 20), paths)
    add(idle, message(3, 300, 30), paths)
    await scanSessionUsage(db, recordSources(paths), { now: () => NOW })
    expect(costsBySession(db).get(`claude:${b.nativeRef}`)).toMatchObject({ partial: false })
    // Written after the pass with nothing moving either session (a turn in progress), and more of b than the budget
    // covers once a is read.
    appendFileSync(paths.get(a.nativeRef)!, message(4, 400, 40))
    appendFileSync(bPath, message(5, 500, 50))
    const budget = bytes(message(4, 400, 40))
    const sessions = [a, b].map(({ provider, nativeRef }) => ({ provider, nativeRef }))
    expect(await scanSessionUsage(db, recordSources(paths), { now: () => NOW + 1_000, readBytes: budget, passBytes: budget, sessions })).toBe(true)
    expect(used(a.nativeRef)).toEqual({ input: 500, output: 50 })
    // b was looked at though the budget was spent: its new usage is not read, and its cost reads as so far, not done.
    expect(used(b.nativeRef)).toEqual({ input: 200, output: 20 })
    expect(costsBySession(db).get(`claude:${b.nativeRef}`)).toMatchObject({ partial: true })
    expect(scansOf(db, 'usage_scans', 'claude', b.nativeRef)).toMatchObject([{ path: bPath, scannedAt: 0 }])
    // Only the sessions named: one not named is not read.
    expect(used(idle.nativeRef)).toEqual({ input: 300, output: 30 })
    // The next read takes b up.
    await scanSessionUsage(db, recordSources(paths), { now: () => NOW + 2_000, sessions })
    expect(used(b.nativeRef)).toEqual({ input: 700, output: 70 })
    expect(costsBySession(db).get(`claude:${b.nativeRef}`)).toMatchObject({ partial: false })
  })

  it('runs one usage scan at a time, so two started together never count what a record gained twice', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const path = add(s, message(1, 100, 10), paths)
    await scanSessionUsage(db, recordSources(paths), { now: () => NOW })
    appendFileSync(path, message(2, 200, 20))
    const sessions = [{ provider: s.provider, nativeRef: s.nativeRef }]
    // The watcher's pass and a session's own read, both from where the last read stopped.
    await Promise.all([
      scanSessionUsage(db, recordSources(paths), { now: () => NOW + 1_000, sessions }),
      scanSessionUsage(db, recordSources(paths), { now: () => NOW + 1_000, sessions }),
    ])
    expect(used(s.nativeRef)).toEqual({ input: 300, output: 30 })
  })

  it('reads a record longer than one step over several passes, counting each request once', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const lines = Array.from({ length: 6 }, (_, i) => message(i + 1, 10, 1))
    add(s, lines.join(''), paths)
    const step = bytes(lines[0]!, lines[1]!)
    let passes = 0
    while ((scansOf(db, 'usage_scans', 'claude', s.nativeRef)[0]?.scannedTo ?? 0) < bytes(...lines)) {
      await scanSessionUsage(db, recordSources(paths), { now: () => NOW + passes * 1_000, readBytes: step, passBytes: step })
      expect(++passes).toBeLessThan(10)
    }
    expect(passes).toBe(3)
    expect(used(s.nativeRef)).toEqual({ input: 60, output: 6 })
    // Read to its end: no longer a candidate.
    expect(scanCandidates(db, 'usage_scans', 10, ['claude'], NOW + passes * 1_000)).toEqual([])
  })

  it('a session with no record yet is passed over and marked, without blocking the others', async () => {
    const paths = new Map<string, string>()
    const none = session({ lastActivityAt: NOW - 1_000 })
    upsertExternalSession(db, none)
    const s = session({ lastActivityAt: NOW - 2_000 })
    add(s, message(1, 100, 10), paths)
    expect(await scanSessionUsage(db, recordSources(paths), { now: () => NOW })).toBe(true)
    expect(scansOf(db, 'usage_scans', 'claude', none.nativeRef)).toEqual([{ path: '', scannedTo: 0, scannedAt: NOW - 1 }])
    expect(used(s.nativeRef)).toEqual({ input: 100, output: 10 })
  })

  it('logs a failing record lookup and goes on', async () => {
    const paths = new Map<string, string>()
    const s = session()
    add(s, message(1, 100, 10), paths)
    const failing = recordSources(paths, {
      recordPath: async () => {
        throw new Error('permission denied')
      },
    })
    // Marked read with an empty path, its first scan: its cost (none) now shows, so the pass says so.
    expect(await scanSessionUsage(db, failing, { now: () => NOW, log: (m) => logs.push(m) })).toBe(true)
    expect(scansOf(db, 'usage_scans', 'claude', s.nativeRef)).toEqual([{ path: '', scannedTo: 0, scannedAt: NOW - 1 }])
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatch(new RegExp(`usage from claude session ${s.nativeRef}.*permission denied`))
  })
})

describe('subagent records', () => {
  const withSubagents = (s: OutsideSession, paths: Map<string, string>, record: string, agents: Record<string, string>) => {
    const path = add(s, record, paths)
    const dir = join(root, s.nativeRef, 'subagents')
    mkdirSync(dir, { recursive: true })
    for (const [name, text] of Object.entries(agents)) writeFileSync(join(dir, name), text)
    return { path, dir }
  }

  it("counts its subagents' records as the session's, and forgets the usage of one that vanished", async () => {
    const paths = new Map<string, string>()
    const s = session()
    const sources = recordSources(paths, { subRecords: subagentRecords })
    const { path, dir } = withSubagents(s, paths, message(1, 100, 10), {
      'agent-a1.jsonl': message(2, 20, 2),
      'agent-b2.jsonl': message(3, 30, 3),
    })
    expect(await scanSessionUsage(db, sources, { now: () => NOW })).toBe(true)
    expect(used(s.nativeRef)).toEqual({ input: 150, output: 15 })
    expect(scansOf(db, 'usage_scans', 'claude', s.nativeRef).map((x) => x.path)).toEqual([path, join(dir, 'agent-a1.jsonl'), join(dir, 'agent-b2.jsonl')])

    rmSync(join(dir, 'agent-b2.jsonl'))
    moved(s, NOW + 500)
    expect(await scanSessionUsage(db, sources, { now: () => NOW + 1_000 })).toBe(true)
    expect(used(s.nativeRef)).toEqual({ input: 120, output: 12 })
    expect(scansOf(db, 'usage_scans', 'claude', s.nativeRef).map((x) => x.path)).toEqual([path, join(dir, 'agent-a1.jsonl')])
  })

  it("counts a fork's own messages, not the parent's it starts with, and a subagent record's under the session's id", async () => {
    const paths = new Map<string, string>()
    const s = session()
    const parentRef = '00000000-0000-4000-8000-00000000aaaa'
    const under = (sessionId: string, line: string) => JSON.stringify({ ...JSON.parse(line), sessionId }) + '\n'
    // The fork's transcript opens with its parent's conversation, still under the parent's id.
    const record = under(parentRef, message(1, 1_000, 100)) + under(parentRef, message(2, 2_000, 200)) + under(s.nativeRef, message(3, 300, 30))
    withSubagents(s, paths, record, { 'agent-a1.jsonl': under(s.nativeRef, message(4, 40, 4)) })
    expect(await scanSessionUsage(db, recordSources(paths, { subRecords: subagentRecords }), { now: () => NOW })).toBe(true)
    expect(used(s.nativeRef)).toEqual({ input: 340, output: 34 })
  })

  it('keeps the usage of subagent records it cannot list, and still reads the parent', async () => {
    const paths = new Map<string, string>()
    const s = session()
    const { path } = withSubagents(s, paths, message(1, 100, 10), { 'agent-a1.jsonl': message(2, 20, 2) })
    await scanSessionUsage(db, recordSources(paths, { subRecords: subagentRecords }), { now: () => NOW })
    appendFileSync(path, message(3, 300, 30))
    moved(s, NOW + 500)
    const failing = recordSources(paths, {
      subRecords: async () => {
        throw new Error('EMFILE')
      },
    })
    expect(await scanSessionUsage(db, failing, { now: () => NOW + 1_000, log: (m) => logs.push(m) })).toBe(true)
    expect(used(s.nativeRef)).toEqual({ input: 420, output: 42 })
    expect(logs).toHaveLength(1)
  })
})

describe('board rows', () => {
  it("carry the session's cost once its records were read, and nothing so far before", async () => {
    const paths = new Map<string, string>()
    const s = session()
    add(s, message(1, 1_000, 100), paths)
    const rowOf = () => outsideRows(db, root, recordSources(paths)).find((r) => r.title === s.title)
    expect(rowOf()?.cost).toEqual({ usd: 0, unpriced: [], partial: true })
    await scanSessionUsage(db, recordSources(paths), { now: () => NOW })
    const cost = costsBySession(db).get(`claude:${s.nativeRef}`)
    expect(cost?.usd).toBeGreaterThan(0)
    expect(cost?.unpriced).toEqual([])
    expect(rowOf()?.cost).toEqual(cost)
  })

  it("carry a run's cost by its session", async () => {
    const paths = new Map<string, string>()
    const ref = '00000000-0000-4000-8000-0000000000ff'
    const run = createRun(db, { instruction: 'Tidy it', provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: root })
    db.prepare('UPDATE runs SET native_ref = ?, last_event_at = ?, started_at = ? WHERE id = ?').run(ref, NOW - 1_000, NOW - 1_000, run.id)
    const path = join(root, `${ref}.jsonl`)
    writeFileSync(path, message(1, 1_000, 100))
    paths.set(ref, path)
    await scanSessionUsage(db, recordSources(paths), { now: () => NOW })
    const row = runRows(db, root, recordSources(paths)).find((r) => r.id === run.id)
    expect(row?.cost).toEqual(costsBySession(db).get(`claude:${ref}`))
    expect(row?.cost?.usd).toBeGreaterThan(0)
  })

  it("give a run nothing so far while it starts or once it has a session to read, and no cost if it ended with none", () => {
    const run = createRun(db, { instruction: 'Tidy it', provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: root })
    const rowOf = () => runRows(db, root, recordSources(new Map())).find((r) => r.id === run.id)
    const status = (to: string) => db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(to, run.id)
    expect(rowOf()).toBeDefined()
    // Still starting, its provider not yet answered: its card waits on it.
    status('starting')
    expect(rowOf()?.cost).toEqual({ usd: 0, unpriced: [], partial: true })
    // Its start failed: nothing will ever be read for it.
    status('failed')
    expect(rowOf()).not.toHaveProperty('cost')
    db.prepare('UPDATE runs SET native_ref = ? WHERE id = ?').run('00000000-0000-4000-8000-0000000000fe', run.id)
    expect(rowOf()?.cost).toEqual({ usd: 0, unpriced: [], partial: true })
  })
})
