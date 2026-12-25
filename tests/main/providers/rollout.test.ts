// @vitest-environment node
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findRollout, ROLLOUT_TAIL_BYTES, rolloutFinder, rolloutOpenTurn, rolloutTurnSpans } from '../../../src/main/providers/codex/rollout'

const listed = vi.hoisted(() => [] as string[])
vi.mock('node:fs/promises', async (actual) => {
  const fs = await actual<typeof import('node:fs/promises')>()
  const readdir = ((path: string, ...args: unknown[]) => {
    listed.push(String(path))
    return (fs.readdir as (...args: unknown[]) => unknown)(path, ...args)
  }) as typeof fs.readdir
  return { ...fs, readdir, default: { ...fs, readdir } }
})

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-rollout-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const event = (type: string) => JSON.stringify({ timestamp: '2026-11-30T15:11:27.000Z', type: 'event_msg', payload: { type } })
const item = (text: string) => JSON.stringify({ timestamp: '2026-11-30T15:11:28.000Z', type: 'response_item', payload: { type: 'message', text } })
const write = (lines: string[]) => {
  const path = join(dir, 'rollout.jsonl')
  writeFileSync(path, lines.join('\n') + '\n')
  return path
}

/** A rollout's response items as the thread view reads them. */
const said = (role: string, text: string) =>
  JSON.stringify({ timestamp: '2026-11-30T15:11:28.000Z', type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } })
const call = (name: string, args: object) =>
  JSON.stringify({ timestamp: '2026-11-30T15:11:29.000Z', type: 'response_item', payload: { type: 'function_call', name, call_id: name, arguments: JSON.stringify(args) } })

describe('rolloutOpenTurn step', () => {
  const stepOf = async (path: string) => (await rolloutOpenTurn(path))?.step
  it("is the running turn's newest tool call as the thread shows it, else its newest text on one line", async () => {
    const earlier = [event('task_started'), said('user', 'Fix it'), call('apply_patch', { input: 'x' }), said('assistant', 'Fixed.'), event('task_complete')]
    const turn = [event('task_started'), said('user', 'Now test it'), said('assistant', 'Running\nthe tests'), call('exec_command', { cmd: 'pnpm test' })]
    expect(await stepOf(write([...earlier, ...turn]))).toEqual({ tool: { name: 'exec_command', summary: 'pnpm test' }, text: null })
    expect(await stepOf(write([...earlier, ...turn, said('assistant', 'Tests pass,\nwriting it up')]))).toEqual({ tool: null, text: 'Tests pass, writing it up' })
  })

  it('is found in a tail the running turn fills, past its own start', async () => {
    const filler = said('assistant', 'x'.repeat(4096))
    const lines = [event('task_started'), ...Array.from({ length: Math.ceil((ROLLOUT_TAIL_BYTES * 1.5) / filler.length) }, () => filler)]
    expect(await stepOf(write([...lines, call('exec_command', { cmd: 'pnpm build' }), event('token_count')]))).toEqual({
      tool: { name: 'exec_command', summary: 'pnpm build' },
      text: null,
    })
  })

  it("is the newest call through the output, reasoning and events after it, and a torn last line", async () => {
    const line = (type: string, payload: object) => JSON.stringify({ timestamp: '2026-11-30T15:11:30.000Z', type, payload })
    const after = [
      line('response_item', { type: 'function_call_output', call_id: 'exec_command', output: 'PASS 12 tests' }),
      line('response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Tests pass.' }], encrypted_content: null }),
      line('event_msg', { type: 'agent_message', message: 'Tests pass.' }),
      line('event_msg', { type: 'exec_command_end', call_id: 'exec_command', exit_code: 0 }),
      line('event_msg', { type: 'token_count' }),
    ]
    const torn = line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'All green' }] }).slice(0, 60)
    const path = join(dir, 'rollout.jsonl')
    writeFileSync(path, [event('task_started'), said('user', 'Run the tests'), call('exec_command', { cmd: 'pnpm test' }), ...after, torn].join('\n'))
    expect(await stepOf(path)).toEqual({ tool: { name: 'exec_command', summary: 'pnpm test' }, text: null })
  })

  it("is a patch Codex records as a custom tool call, by the file it first touches", async () => {
    const patch = JSON.stringify({
      timestamp: '2026-11-30T11:00:11.000Z',
      type: 'response_item',
      payload: { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_2', name: 'apply_patch', input: '*** Begin Patch\n*** Add File: src/health.ts\n+export const ok = true\n*** End Patch\n' },
    })
    const output = JSON.stringify({ timestamp: '2026-11-30T11:00:12.000Z', type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_2', output: 'Done' } })
    expect(await stepOf(write([event('task_started'), said('user', 'Add a health check'), patch, output]))).toEqual({ tool: { name: 'apply_patch', summary: 'src/health.ts' }, text: null })
  })

  it("is Codex's own web search, by its query", async () => {
    const search = JSON.stringify({
      timestamp: '2026-11-30T11:00:11.000Z',
      type: 'response_item',
      payload: { type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'vite 7 release notes' } },
    })
    expect(await stepOf(write([event('task_started'), said('user', 'What changed in vite 7?'), search]))).toEqual({ tool: { name: 'web_search', summary: 'vite 7 release notes' }, text: null })
  })

  it('is the newest call though a single output after it is larger than the tail', async () => {
    const output = JSON.stringify({
      timestamp: '2026-11-30T15:11:30.000Z',
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'exec_command', output: 'y'.repeat(ROLLOUT_TAIL_BYTES * 1.5) },
    })
    const path = write([event('task_started'), said('user', 'Dump the log'), call('exec_command', { cmd: 'cat build.log' }), output])
    expect(await rolloutOpenTurn(path)).toEqual({ step: { tool: { name: 'exec_command', summary: 'cat build.log' }, text: null } })
    // Ended after it: closed, however large its output.
    expect(await rolloutOpenTurn(write([event('task_started'), call('exec_command', { cmd: 'cat build.log' }), output, event('task_complete')]))).toBeNull()
  })

  it("carries its newest reasoning summary's headline while nothing was written after it", async () => {
    const reasoning = (...texts: string[]) =>
      JSON.stringify({
        timestamp: '2026-11-30T15:11:30.000Z',
        type: 'response_item',
        payload: { type: 'reasoning', summary: texts.map((text) => ({ type: 'summary_text', text })), encrypted_content: 'x' },
      })
    const agentMessage = (message: string) => JSON.stringify({ timestamp: '2026-11-30T15:11:31.000Z', type: 'event_msg', payload: { type: 'agent_message', message } })
    const start = [event('task_started'), said('user', 'Fix the layout')]
    const test = call('exec_command', { cmd: 'pnpm test' })
    // Only thought so far: a step with only that thought, by the newest section's bold heading.
    expect(await stepOf(write([...start, reasoning('**Reading the card**\n\nIt grows.', '**Checking the layout constraints**\n\nThe column is fixed.')]))).toEqual({
      tool: null,
      text: null,
      thought: 'Checking the layout constraints',
    })
    // A tool call after it leaves it standing beside the call.
    expect(await stepOf(write([...start, reasoning('**Checking the layout**'), test]))).toEqual({ tool: { name: 'exec_command', summary: 'pnpm test' }, text: null, thought: 'Checking the layout' })
    // Text written after it says more: as a message item, or as its event landing first.
    expect(await stepOf(write([...start, reasoning('**Checking the layout**'), test, said('assistant', 'Tests pass.')]))).toEqual({ tool: null, text: 'Tests pass.' })
    expect(await stepOf(write([...start, reasoning('**Checking the layout**'), test, agentMessage('Tests pass.')]))).toEqual({ tool: { name: 'exec_command', summary: 'pnpm test' }, text: null })
    // Reasoning Codex summarized as nothing: no thought.
    expect(await stepOf(write([...start, reasoning(), test]))).toEqual({ tool: { name: 'exec_command', summary: 'pnpm test' }, text: null })
    // The turn before's thinking never stands in for the new turn's, nor shows once a turn ended.
    const earlier = [...start, reasoning('**Checking the layout**'), test, event('task_complete')]
    expect(await stepOf(write([...earlier, event('task_started'), said('user', 'Now the board')]))).toBeNull()
    expect(await rolloutOpenTurn(write(earlier))).toBeNull()
  })

  it('is null while the turn has only its prompt (the turn before never stands in), and with no file', async () => {
    const earlier = [event('task_started'), said('user', 'Fix it'), call('apply_patch', { input: 'x' }), event('task_complete')]
    expect(await stepOf(write([...earlier, event('task_started'), said('user', 'Now test it')]))).toBeNull()
    expect(await stepOf(write([...earlier, event('task_started'), call('exec_command', { cmd: 'ls' }), said('user', 'Also lint')]))).toBeNull()
    expect(await stepOf(join(dir, 'missing.jsonl'))).toBeUndefined()
  })
})

describe('rolloutOpenTurn', () => {
  const isOpen = async (path: string) => (await rolloutOpenTurn(path)) !== null
  it('a turn started with no end since is open (another process is running it)', async () => {
    expect(await isOpen(write([event('task_started'), event('task_complete'), event('task_started'), item('working'), event('token_count')]))).toBe(true)
  })

  it('a turn that completed or was aborted is not open', async () => {
    expect(await isOpen(write([event('task_started'), item('done'), event('task_complete')]))).toBe(false)
    expect(await isOpen(write([event('task_started'), item('stopped'), event('turn_aborted')]))).toBe(false)
  })

  it('reads only the tail: a turn whose output fills the tail is still open, and a cut first line is skipped', async () => {
    const filler = item('x'.repeat(4096))
    const lines = [event('task_started'), ...Array.from({ length: Math.ceil((ROLLOUT_TAIL_BYTES * 1.5) / filler.length) }, () => filler)]
    expect(await isOpen(write(lines))).toBe(true)
    expect(await isOpen(write([event('task_started'), ...lines.slice(1), event('task_complete')]))).toBe(false)
  })

  it('a file larger than the tail with no lifecycle event in it is open, however much of it a wider read takes in', async () => {
    // Over the tail, within the wider read: no call and no lifecycle event anywhere, so the wider read finds nothing.
    const output = JSON.stringify({ timestamp: '2026-11-30T15:11:30.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'x', output: 'y'.repeat(ROLLOUT_TAIL_BYTES * 1.5) } })
    expect(await rolloutOpenTurn(write([item('session meta only'), output]))).toEqual({ step: null })
  })

  it('a small file with no lifecycle event, or no file, is not open', async () => {
    expect(await isOpen(write([item('session meta only')]))).toBe(false)
    expect(await isOpen(join(dir, 'missing.jsonl'))).toBe(false)
  })
})

describe('findRollout', () => {
  const ID = '019a0000-0000-7000-8000-000000000007'
  const place = (...parts: string[]): string => {
    mkdirSync(join(dir, ...parts.slice(0, -1)), { recursive: true })
    const path = join(dir, ...parts)
    writeFileSync(path, event('task_started') + '\n')
    return path
  }

  it('finds a thread rollout by the id its file name ends with, in the dated sessions folders', async () => {
    place('sessions', '2026', '11', '29', 'rollout-2026-11-29T09-00-00-019a0000-0000-7000-8000-000000000008.jsonl')
    const path = place('sessions', '2026', '11', '30', `rollout-2026-11-30T10-00-00-${ID}.jsonl`)
    expect(await findRollout(ID, { CODEX_HOME: dir })).toBe(path)
  })

  it('finds an archived rollout too', async () => {
    const path = place('archived_sessions', `rollout-2026-11-30T10-00-00-${ID}.jsonl`)
    expect(await findRollout(ID, { CODEX_HOME: dir })).toBe(path)
  })

  it('looks again when a remembered rollout moved (archived since)', async () => {
    const live = place('sessions', '2026', '11', '30', `rollout-2026-11-30T10-00-00-${ID}.jsonl`)
    expect(await findRollout(ID, { CODEX_HOME: dir })).toBe(live)
    unlinkSync(live)
    const archived = place('archived_sessions', `rollout-2026-11-30T10-00-00-${ID}.jsonl`)
    expect(await findRollout(ID, { CODEX_HOME: dir })).toBe(archived)
  })

  it('finds a rollout Codex compressed once its thread finished, the newest written whether plain or compressed', async () => {
    const compressed = place('sessions', '2026', '11', '30', `rollout-2026-11-30T10-00-00-${ID}.jsonl.zst`)
    utimesSync(compressed, new Date('2026-11-30T12:00:00Z'), new Date('2026-11-30T12:00:00Z'))
    // A stale plain copy, written before the rollout was compressed, does not stand in for it.
    const stale = place('archived_sessions', `rollout-2026-11-30T10-00-00-${ID}.jsonl`)
    utimesSync(stale, new Date('2026-11-30T11:00:00Z'), new Date('2026-11-30T11:00:00Z'))
    expect(await findRollout(ID, { CODEX_HOME: dir })).toBe(compressed)
  })

  it('never remembers a compressed rollout, so the plain one its thread is written to again is found at once', async () => {
    const compressed = place('sessions', '2026', '11', '30', `rollout-2026-11-30T10-00-00-${ID}.jsonl.zst`)
    utimesSync(compressed, new Date('2026-11-30T12:00:00Z'), new Date('2026-11-30T12:00:00Z'))
    expect(await findRollout(ID, { CODEX_HOME: dir })).toBe(compressed)
    // The thread taken up again: Codex writes a new plain rollout elsewhere, and the compressed one stays.
    const plain = place('sessions', '2026', '12', '07', `rollout-2026-12-07T09-00-00-${ID}.jsonl`)
    utimesSync(plain, new Date('2026-12-07T09:00:00Z'), new Date('2026-12-07T09:00:00Z'))
    expect(await findRollout(ID, { CODEX_HOME: dir })).toBe(plain)
  })

  it('refreshes a still-existing plain path after a conflicting completion and keeps the new path warm', async () => {
    const env = { CODEX_HOME: dir }
    const old = place('sessions', `rollout-2026-11-30T10-00-00-${ID}.jsonl`)
    utimesSync(old, 1, 1)
    expect(await findRollout(ID, env)).toBe(old)
    const current = place('sessions', `rollout-2026-12-01T10-00-00-${ID}.jsonl`)
    const find = rolloutFinder(env, { reusePlain: true })
    listed.length = 0
    expect(await find(ID)).toBe(old)
    expect(listed).toHaveLength(0)
    expect(await find(ID, true)).toBe(current)
    expect(await findRollout(ID, env)).toBe(current)
    expect(listed).toHaveLength(2)
  })

  it('shares concurrent fallback lookups, revalidates vanished files and resolves the current home', async () => {
    const env = { CODEX_HOME: dir }
    const a = place('sessions', `rollout-2026-11-30T10-00-00-${ID}.jsonl`)
    const b = place('archived_sessions', 'rollout-2026-11-30T10-00-00-archive-ref.jsonl.zst')
    const find = rolloutFinder(env)
    listed.length = 0
    const pendingA = find(ID)
    const pendingB = find('archive-ref')
    expect(await pendingA).toBe(a)
    expect(await pendingB).toBe(b)
    expect(listed).toEqual([join(dir, 'sessions'), join(dir, 'archived_sessions')])
    unlinkSync(b)
    expect(await find('archive-ref')).toBeNull()
    expect(await find('missed-ref')).toBeNull()
    expect(listed).toHaveLength(2)

    const next = place('next', 'sessions', `rollout-2026-11-30T10-00-00-${ID}.jsonl`)
    env.CODEX_HOME = join(dir, 'next')
    expect(await find(ID)).toBe(next)
    expect(listed.slice(2)).toEqual([
      join(env.CODEX_HOME, 'sessions'), join(env.CODEX_HOME, 'archived_sessions'),
    ])
  })

  it('remembers a miss for 2 seconds, then searches again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const id = '019a0000-0000-7000-8000-0000000000aa'
      expect(await findRollout(id, { CODEX_HOME: dir })).toBeNull()
      const path = place('sessions', '2026', '11', '30', `rollout-2026-11-30T10-00-00-${id}.jsonl`)
      vi.advanceTimersByTime(1_999)
      expect(await findRollout(id, { CODEX_HOME: dir })).toBeNull()
      vi.advanceTimersByTime(1)
      expect(await findRollout(id, { CODEX_HOME: dir })).toBe(path)
    } finally {
      vi.useRealTimers()
    }
  })

  it('is null for an unknown thread, a missing home, or an id that is not a plain token', async () => {
    place('sessions', '2026', '11', '30', `rollout-2026-11-30T10-00-00-${ID}.jsonl`)
    expect(await findRollout('019a0000-0000-7000-8000-0000000000ff', { CODEX_HOME: dir })).toBeNull()
    expect(await findRollout(ID, { CODEX_HOME: join(dir, 'none') })).toBeNull()
    expect(await findRollout('../x', { CODEX_HOME: dir })).toBeNull()
    expect(await findRollout('', { CODEX_HOME: dir })).toBeNull()
  })
})

describe('rolloutTurnSpans', () => {
  const at = (type: string, time: string) => JSON.stringify({ timestamp: time, type: 'event_msg', payload: { type } })

  it('pairs a child wait across incremental reads and excludes an overnight abort', async () => {
    const start = '2026-11-30T10:00:00.000Z'
    const time = (minutes: number) => new Date(Date.parse(start) + minutes * 60_000).toISOString()
    const line = (type: string, minutes: number) => JSON.stringify({
      timestamp: time(minutes), type: 'response_item', payload: { type, name: 'request_user_input', call_id: 'a' },
    })
    const path = write([at('task_started', start), line('function_call', 5)])
    const first = await rolloutTurnSpans(path, Date.parse(time(6)))
    expect(first?.spans[0]?.pauses).toEqual([{ start: Date.parse(time(5)), end: null }])
    appendFileSync(path, line('function_call_output', 10) + '\n' + at('turn_aborted', time(900)) + '\n')
    const second = await rolloutTurnSpans(path, Date.parse(time(900)), first!.read)
    expect(second?.spans[0]).toMatchObject({ endedAt: time(10), pauses: [{ start: Date.parse(time(5)), end: Date.parse(time(10)) }] })
  })

  it("gives every turn from its start to its end, completed or aborted, and a last one still open with the rollout's last write", async () => {
    const path = write([
      at('task_started', '2026-11-30T10:00:00.000Z'), said('user', 'Review it'), at('task_complete', '2026-11-30T10:20:00.000Z'),
      at('task_started', '2026-11-30T11:00:00.000Z'), at('turn_aborted', '2026-11-30T11:05:00.000Z'),
      at('task_started', '2026-11-30T12:00:00.000Z'), call('exec_command', { cmd: 'pnpm test' }),
    ])
    const written = new Date('2026-11-30T12:30:00.000Z')
    const own = (startedAt: string) => ({ id: `rollout.jsonl@${startedAt}`, startedAt, ownRecord: true })
    expect((await rolloutTurnSpans(path, written.getTime()))?.spans).toEqual([
      { ...own('2026-11-30T10:00:00.000Z'), endedAt: '2026-11-30T10:20:00.000Z' },
      { ...own('2026-11-30T11:00:00.000Z'), endedAt: '2026-11-30T11:05:00.000Z' },
      { ...own('2026-11-30T12:00:00.000Z'), endedAt: null, lastAt: written.toISOString() },
    ])
  })

  it('ends a turn that never ended (Codex stopped under it) at its last line, not at the end of the turn after it', async () => {
    const line = (time: string) => JSON.stringify({ timestamp: time, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [] } })
    const path = write([
      at('task_started', '2026-11-30T09:00:00.000Z'), line('2026-11-30T09:20:00.000Z'),
      at('task_started', '2026-11-30T14:00:00.000Z'), at('task_complete', '2026-11-30T14:10:00.000Z'),
    ])
    expect((await rolloutTurnSpans(path, Date.now()))?.spans).toEqual([
      { id: 'rollout.jsonl@2026-11-30T09:00:00.000Z', startedAt: '2026-11-30T09:00:00.000Z', endedAt: '2026-11-30T09:20:00.000Z', ownRecord: true },
      { id: 'rollout.jsonl@2026-11-30T14:00:00.000Z', startedAt: '2026-11-30T14:00:00.000Z', endedAt: '2026-11-30T14:10:00.000Z', ownRecord: true },
    ])
  })

  it('reads a rollout larger than one chunk whole, and gives none for a file that is gone', async () => {
    const filler = said('assistant', 'x'.repeat(4096))
    const path = write([
      at('task_started', '2026-11-30T10:00:00.000Z'),
      ...Array.from({ length: Math.ceil((ROLLOUT_TAIL_BYTES * 2.5) / filler.length) }, () => filler),
      at('task_complete', '2026-11-30T10:40:00.000Z'),
    ])
    expect((await rolloutTurnSpans(path, Date.now()))?.spans).toEqual([
      { id: 'rollout.jsonl@2026-11-30T10:00:00.000Z', startedAt: '2026-11-30T10:00:00.000Z', endedAt: '2026-11-30T10:40:00.000Z', ownRecord: true },
    ])
    unlinkSync(path)
    expect(await rolloutTurnSpans(path, Date.now())).toBeNull()
  })

  it('goes on from where the last read stopped, reading a line Codex was still writing again once it ends', async () => {
    const path = write([at('task_started', '2026-11-30T10:00:00.000Z'), at('task_complete', '2026-11-30T10:10:00.000Z')])
    const first = await rolloutTurnSpans(path, Date.now())
    appendFileSync(path, at('task_started', '2026-11-30T11:00:00.000Z') + '\n' + at('task_complete', '2026-11-30T11:25:00.000Z').slice(0, 30))
    const written = new Date('2026-11-30T11:30:00.000Z')
    const second = await rolloutTurnSpans(path, written.getTime(), first!.read)
    const own = (startedAt: string, endedAt: string | null) => ({ id: `rollout.jsonl@${startedAt}`, startedAt, endedAt, ownRecord: true })
    // The half-written last line does not parse: the turn is open, and its line is read again by the next read.
    expect(second?.spans).toEqual([
      own('2026-11-30T10:00:00.000Z', '2026-11-30T10:10:00.000Z'),
      { ...own('2026-11-30T11:00:00.000Z', null), lastAt: written.toISOString() },
    ])
    appendFileSync(path, at('task_complete', '2026-11-30T11:25:00.000Z').slice(30) + '\n')
    const third = await rolloutTurnSpans(path, Date.now(), second!.read)
    expect(third?.spans).toEqual([
      own('2026-11-30T10:00:00.000Z', '2026-11-30T10:10:00.000Z'),
      own('2026-11-30T11:00:00.000Z', '2026-11-30T11:25:00.000Z'),
    ])
    // Read from the start, the whole file gives the same.
    expect((await rolloutTurnSpans(path, Date.now()))?.spans).toEqual(third?.spans)
    truncateSync(path, 0)
    expect((await rolloutTurnSpans(path, Date.now()))?.spans).toEqual([])
  })
})
