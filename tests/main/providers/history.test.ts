import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ClaudeAdapter } from '../../../src/main/providers/claude/adapter'
import { CLAUDE_TAIL_BYTES, claudeTranscriptFile, DOCUMENT_PROMPT, FILE_PROMPT, forgetOrbitPosters, IMAGE_PROMPT, PDF_PROMPT, promptText, trustOrbitPosters } from '../../../src/main/providers/claude/history'
import { midTurnLines, peerLine, queueLine, spoofText, type PeerLineOpts, orbitPoster } from '../outside/peerLines'
import { CodexAdapter } from '../../../src/main/providers/codex/adapter'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { fileLine } from '../../../src/shared/attachments'
import { renameRequestText } from '../../../src/main/rename/request'
import { FakeAppServer, HOLD, loadFixture, noSkills, serveThreadHistory } from './fakeAppServer'

type Json = Record<string, unknown>

const FIXTURES = join(__dirname, '../../fixtures')
const claudeFixture = (name: string) => readFileSync(join(FIXTURES, 'claude', `${name}.jsonl`), 'utf8')
const codexFixture = (name: string) => JSON.parse(readFileSync(join(FIXTURES, 'codex', `${name}.json`), 'utf8')) as Json

const SESSIONS = {
  tools: 'aaaaaaaa-0000-4000-8000-000000000001',
  interrupt: 'aaaaaaaa-0000-4000-8000-000000000002',
  inProgress: 'aaaaaaaa-0000-4000-8000-000000000003',
  authError: 'aaaaaaaa-0000-4000-8000-000000000004',
}

const prompt = (text: string, timestamp: string) =>
  JSON.stringify({ type: 'user', timestamp, promptSource: 'sdk', message: { role: 'user', content: text } })
const lastPrompt = (text: string) => JSON.stringify({ type: 'last-prompt', lastPrompt: text, leafUuid: 'x', sessionId: 's' })
const orphanAnswer = (text: string, timestamp: string) =>
  JSON.stringify({
    type: 'assistant',
    timestamp,
    message: { id: `msg_${timestamp}`, role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' },
  })
const orphanToolUse = (timestamp: string) =>
  JSON.stringify({
    type: 'assistant',
    timestamp,
    message: { id: 'msg_tool', role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }], stop_reason: 'tool_use' },
  })
/** Bulky non-message records, like the CLI's api-request blobs: `windows` times the 2 MB tail. */
const filler = (windows: number): string[] => {
  const line = JSON.stringify({ type: 'api-request-blob', blob: 'x'.repeat(64 * 1024) })
  return Array.from({ length: Math.ceil((CLAUDE_TAIL_BYTES * windows) / line.length) }, () => line)
}

describe('Claude history', () => {
  let root: string

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  /** A projects dir like ~/.claude/projects: one folder per encoded cwd, one transcript per session. */
  function projects(files: Record<string, { dir: string; content: string }>): ClaudeAdapter {
    root = mkdtempSync(join(tmpdir(), 'orbit-history-'))
    mkdirSync(join(root, '-Users-someone-elsewhere'), { recursive: true })
    writeFileSync(join(root, '-Users-someone-elsewhere', 'bbbbbbbb-0000-4000-8000-000000000009.jsonl'), claudeFixture('history-tools'))
    for (const [session, { dir, content }] of Object.entries(files)) {
      mkdirSync(join(root, dir), { recursive: true })
      writeFileSync(join(root, dir, `${session}.jsonl`), content)
    }
    return new ClaudeAdapter({ injectSkills: noSkills, env: { CLAUDE_PROJECTS_DIR: root } })
  }

  it('claude history says the last turn waits on the person while a question Claude asked has no answer', async () => {
    const at = (s: number) => `2026-11-30T15:00:${String(s).padStart(2, '0')}.000Z`
    const entry = (o: object) => JSON.stringify(o)
    const prompt = entry({ type: 'user', timestamp: at(0), message: { role: 'user', content: 'Plan the migration' } })
    const ask = entry({
      type: 'assistant',
      timestamp: at(5),
      message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_ask', name: 'AskUserQuestion', input: {} }] },
    })
    const answer = entry({ type: 'user', timestamp: at(30), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_ask', content: 'Postgres' }] } })
    const other = entry({
      type: 'assistant',
      timestamp: at(5),
      message: { id: 'm2', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: {} }] },
    })
    const adapter = projects({
      'aaaaaaaa-0000-4000-8000-000000000101': { dir: '-x', content: [prompt, ask].join('\n') + '\n' },
      'aaaaaaaa-0000-4000-8000-000000000102': { dir: '-x', content: [prompt, ask, answer].join('\n') + '\n' },
      'aaaaaaaa-0000-4000-8000-000000000103': { dir: '-x', content: [prompt, other].join('\n') + '\n' },
    })
    const waiting = await adapter.readHistory('aaaaaaaa-0000-4000-8000-000000000101')
    expect(waiting).toMatchObject({ awaitingUser: true, turns: [{ status: 'in_progress' }] })
    // Answered: back to working on it. Any other tool still running is not a question.
    expect(waiting?.turns[0]?.pauses).toEqual([{ start: Date.parse(at(5)), end: null }])
    const answered = await adapter.readHistory('aaaaaaaa-0000-4000-8000-000000000102')
    expect(answered?.awaitingUser).toBeUndefined()
    expect(answered?.turns[0]?.pauses).toEqual([{ start: Date.parse(at(5)), end: Date.parse(at(30)) }])
    expect((await adapter.readHistory('aaaaaaaa-0000-4000-8000-000000000103'))?.awaitingUser).toBeUndefined()
    // Left unanswered, then a new prompt typed instead: the new running turn is not waiting on that old question.
    const next = entry({ type: 'user', timestamp: at(40), message: { role: 'user', content: 'Skip that, just use Postgres' } })
    const later = projects({ 'aaaaaaaa-0000-4000-8000-000000000104': { dir: '-x', content: [prompt, ask, next, other].join('\n') + '\n' } })
    const moved = await later.readHistory('aaaaaaaa-0000-4000-8000-000000000104')
    expect(moved?.turns.at(-1)?.status).toBe('in_progress')
    expect(moved?.awaitingUser).toBeUndefined()
  })

  it('claude history says the last turn waits on the person when a desktop turn ended on a next-step question, until anything follows it', async () => {
    const at = (s: number) => `2026-11-30T15:10:${String(s).padStart(2, '0')}.000Z`
    const entry = (o: object) => JSON.stringify(o)
    const prompt = entry({ type: 'user', timestamp: at(0), message: { role: 'user', content: 'Switch to 46 weeks' } })
    const wrapUp = (input: object) =>
      entry({
        type: 'assistant',
        timestamp: at(5),
        message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_w', name: 'mcp__ccd_turn__wrap_up', input }] },
      })
    const shown = (extra: object = {}) =>
      entry({ type: 'user', timestamp: at(6), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_w', content: 'Shown', ...extra }] } })
    const closing = entry({
      type: 'assistant',
      timestamp: at(8),
      message: { id: 'm2', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done. Update the artifact too?' }] },
    })
    const asks = { ask: 'Update the artifact too?', actions: [{ label: 'Yes, update it' }] }
    const reply = entry({ type: 'user', timestamp: at(20), message: { role: 'user', content: 'Yes, update it' } })
    const queued = entry({ type: 'attachment', timestamp: at(20), attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'Yes' } })
    const work = entry({
      type: 'assistant',
      timestamp: at(25),
      message: { id: 'm3', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
    })
    const sessions: Record<string, string[]> = {
      '301': [prompt, wrapUp(asks), shown(), closing],
      '302': [prompt, wrapUp({ recap: 'Done.' }), shown(), closing],
      '303': [prompt, wrapUp(asks), shown(), closing, reply],
      '304': [prompt, wrapUp(asks), shown(), closing, queued],
      '305': [prompt, wrapUp(asks), shown(), closing, work],
      '306': [prompt, wrapUp(asks), shown({ is_error: true })],
      // Asked, but the turn's closing message has not landed: it still runs.
      '307': [prompt, wrapUp(asks), shown()],
      // Asked, then the turn failed on an API error: it failed, and asks nothing.
      '308': [
        prompt,
        wrapUp(asks),
        shown(),
        entry({ type: 'assistant', timestamp: at(9), isApiErrorMessage: true, message: { id: 'm9', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'API Error' }] } }),
      ],
    }
    const ref = (n: string) => `aaaaaaaa-0000-4000-8000-000000000${n}`
    const adapter = projects(Object.fromEntries(Object.entries(sessions).map(([n, lines]) => [ref(n), { dir: '-x', content: lines.join('\n') + '\n' }])))
    const waits = async (n: string) => (await adapter.readHistory(ref(n)))?.awaitingUser
    // Asked as the turn ended: the turn is completed, and it waits on the person.
    expect(await adapter.readHistory(ref('301'))).toMatchObject({ awaitingUser: true, turns: [{ status: 'completed' }] })
    // A wrap-up that asks nothing; one answered by a reply, or by a message sent while a turn ran; more work after it; a
    // wrap-up call that failed (the app showed no box): none waits.
    for (const n of ['302', '303', '304', '305', '306']) expect(await waits(n), n).toBeUndefined()
    // Until the turn completes it is Working, not waiting (a reply is not held for it); a failed turn is Failed.
    expect(await adapter.readHistory(ref('307'))).toMatchObject({ turns: [{ status: 'in_progress' }] })
    expect(await waits('307')).toBeUndefined()
    expect(await adapter.readHistory(ref('308'))).toMatchObject({ turns: [{ status: 'failed' }] })
    expect(await waits('308')).toBeUndefined()
  })

  it("claude history's next-step question closes when a turn Orbit hides runs after it", async () => {
    const at = (s: number) => `2026-11-30T15:11:${String(s).padStart(2, '0')}.000Z`
    const entry = (o: object) => JSON.stringify(o)
    const request = renameRequestText('Slides for Morgan')
    trustOrbitPosters([orbitPoster(4242, [request])])
    try {
      const lines = [
        entry({ type: 'user', timestamp: at(0), message: { role: 'user', content: 'Switch to 46 weeks' } }),
        entry({
          type: 'assistant',
          timestamp: at(5),
          message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_w', name: 'mcp__ccd_turn__wrap_up', input: { ask: 'Update it too?' } }] },
        }),
        entry({ type: 'user', timestamp: at(6), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_w', content: 'Shown' }] } }),
        entry({ type: 'assistant', timestamp: at(8), message: { id: 'm2', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } }),
        peerLine(request, { pid: 4242, uuid: 'p-r', timestamp: new Date().toISOString() }),
      ]
      const adapter = projects({ 'aaaaaaaa-0000-4000-8000-000000000311': { dir: '-x', content: lines.join('\n') + '\n' } })
      const history = await adapter.readHistory('aaaaaaaa-0000-4000-8000-000000000311')
      // Hidden: the last turn is still the one that asked, and it no longer waits.
      expect(history?.turns.map((t) => t.userText)).toEqual(['Switch to 46 weeks'])
      expect(history?.awaitingUser).toBeUndefined()
    } finally {
      forgetOrbitPosters()
    }
  })

  it('claude history opens a new in-progress turn when Claude works again after a system message, not a typed prompt', async () => {
    const at = (s: number) => `2026-11-30T15:21:${String(s).padStart(2, '0')}.000Z`
    const entry = (o: object) => JSON.stringify(o)
    const lines = [
      entry({ type: 'user', timestamp: at(0), message: { role: 'user', content: 'Review the diff' } }),
      entry({ type: 'assistant', timestamp: at(10), message: { id: 'a1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Waiting on the reviewer.' }] } }),
      // A background task's report arrives as a system message; Claude goes back to work with tool calls.
      entry({ type: 'user', timestamp: at(20), isMeta: true, promptSource: 'system', message: { role: 'user', content: 'Reviewer finished' } }),
      entry({ type: 'assistant', timestamp: at(25), message: { id: 'a2', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }),
    ]
    const adapter = projects({ 'aaaaaaaa-0000-4000-8000-000000000201': { dir: '-x', content: lines.join('\n') + '\n' } })
    const history = await adapter.readHistory('aaaaaaaa-0000-4000-8000-000000000201')
    expect(history?.turns.map((t) => [t.userText, t.status])).toEqual([
      ['Review the diff', 'completed'],
      [null, 'in_progress'],
    ])
    // Its start is the line that began it, read in the window: the same on every read.
    expect(history?.turns[1]).toMatchObject({ startedAt: '2026-11-30T15:21:25.000Z', lastAt: '2026-11-30T15:21:25.000Z' })
  })

  it('claude history gives each turn the uuid of the line that began it, which a fork copies; none to a turn whose start the window cut', async () => {
    const at = (s: number) => `2026-11-30T15:22:${String(s).padStart(2, '0')}.000Z`
    const entry = (o: object) => JSON.stringify(o)
    const lines = [
      entry({ type: 'user', uuid: 'u-prompt', timestamp: at(0), message: { role: 'user', content: 'Review the diff' } }),
      entry({ type: 'assistant', uuid: 'u-a1', timestamp: at(10), message: { id: 'a1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } }),
      // Claude working again with no typed prompt: the line that began that turn names it.
      entry({ type: 'assistant', uuid: 'u-again', timestamp: at(20), message: { id: 'a2', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }),
    ]
    const adapter = projects({ 'aaaaaaaa-0000-4000-8000-000000000203': { dir: '-x', content: lines.join('\n') + '\n' } })
    const history = await adapter.readHistory('aaaaaaaa-0000-4000-8000-000000000203')
    expect(history?.turns.map((t) => t.turnId)).toEqual(['u-prompt', 'u-again'])

    // A tail window that starts mid-turn: the turn's first line read is not the one that began it.
    const cut = [...filler(1.2), lines[1]!, lines[2]!]
    const tail = projects({ 'aaaaaaaa-0000-4000-8000-000000000204': { dir: '-x', content: cut.join('\n') + '\n' } })
    const cutHistory = await tail.readHistory('aaaaaaaa-0000-4000-8000-000000000204')
    expect(cutHistory?.turns.map((t) => t.turnId)).toEqual([null, 'u-again'])
  })

  it("claude history gives each turn its last line's time, so a turn that died mid-turn is not counted to the next prompt", async () => {
    const entry = (o: object) => JSON.stringify(o)
    const lines = [
      entry({ type: 'user', timestamp: '2026-11-30T21:00:00.000Z', message: { role: 'user', content: 'Refactor the store' } }),
      entry({ type: 'assistant', timestamp: '2026-11-30T21:00:10.000Z', message: { id: 'a1', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }),
      entry({ type: 'user', timestamp: '2026-11-30T21:00:40.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }),
      // The terminal closed there; `claude --continue` the next morning.
      entry({ type: 'user', timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: 'Where were we?' } }),
      entry({ type: 'assistant', timestamp: '2026-12-01T09:00:05.000Z', message: { id: 'a2', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'The store.' }] } }),
    ]
    const adapter = projects({ 'aaaaaaaa-0000-4000-8000-000000000202': { dir: '-x', content: lines.join('\n') + '\n' } })

    const history = await adapter.readHistory('aaaaaaaa-0000-4000-8000-000000000202')

    expect(history?.turns.map((t) => [t.status, t.startedAt, t.endedAt, t.lastAt])).toEqual([
      ['in_progress', '2026-11-30T21:00:00.000Z', null, '2026-11-30T21:00:40.000Z'],
      ['completed', '2026-12-01T09:00:00.000Z', '2026-12-01T09:00:05.000Z', '2026-12-01T09:00:05.000Z'],
    ])
  })

  it("claude history gives a running last turn's latest step as the thread shows it, and none once the turn ended", async () => {
    const at = (s: number) => `2026-11-30T16:00:${String(s).padStart(2, '0')}.000Z`
    const entry = (o: object) => JSON.stringify(o)
    const assistant = (id: string, s: number, content: object[], stop: string | null = null) =>
      entry({ type: 'assistant', timestamp: at(s), message: { id, role: 'assistant', stop_reason: stop, content } })
    const running = [
      entry({ type: 'user', timestamp: at(0), message: { role: 'user', content: 'Fix the card' } }),
      assistant('a1', 2, [{ type: 'text', text: 'Looking at the card.' }]),
      assistant('a2', 3, [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/repo/src/SessionCard.tsx', old_string: 'a' } }]),
      // A subagent's line (sidechain) is no step of the session's own turn.
      entry({ ...JSON.parse(assistant('s1', 4, [{ type: 'tool_use', id: 's', name: 'Grep', input: { pattern: 'x' } }])), isSidechain: true }),
    ]
    const said = assistant('a3', 5, [{ type: 'text', text: 'Now running\nthe tests.' }])
    const ended = assistant('a4', 6, [{ type: 'text', text: 'Done.' }], 'end_turn')
    const nextPrompt = entry({ type: 'user', timestamp: at(7), message: { role: 'user', content: 'And the board?' } })
    const interrupted = entry({ type: 'user', timestamp: at(8), message: { role: 'user', content: '[Request interrupted by user]' } })
    const records = {
      tool: running,
      text: [...running, said],
      completed: [...running, said, ended],
      interrupted: [...running, interrupted],
      next: [...running, said, ended, nextPrompt],
      overnight: [...running, interrupted.replace(at(8), '2026-12-01T08:00:00.000Z')],
    }
    const id = (n: number) => `aaaaaaaa-0000-4000-8000-00000000030${n}`
    const adapter = projects(Object.fromEntries(Object.values(records).map((lines, n) => [id(n), { dir: '-x', content: lines.join('\n') + '\n' }])))
    const [tool, text, completed, stopped, next] = await Promise.all(Object.keys(records).map(async (_, n) => (await adapter.readHistory(id(n)))?.step))
    // The newest tool call, as a thread shows it: its target on one line.
    expect(tool).toEqual({ tool: { name: 'Edit', summary: '/repo/src/SessionCard.tsx' }, text: null })
    // Text written after it is newer: its words on one line.
    expect(text).toEqual({ tool: null, text: 'Now running the tests.' })
    // Completed or interrupted: no step.
    expect(completed).toBeUndefined()
    expect(stopped).toBeUndefined()
    expect((await adapter.readHistory(id(5)))?.turns[0]?.abandonedAt).toBe(at(3))
    // A new prompt starts a turn with no step yet: the turn before's never stands in.
    expect(next).toBeUndefined()
  })

  it("claude history's running step carries its newest summarized thinking as a headline, only while no text came after it", async () => {
    const at = (s: number) => `2026-11-30T16:00:${String(s).padStart(2, '0')}.000Z`
    const entry = (o: object) => JSON.stringify(o)
    const assistant = (id: string, s: number, content: object[], stop: string | null = null) =>
      entry({ type: 'assistant', timestamp: at(s), message: { id, role: 'assistant', stop_reason: stop, content } })
    const prompt = (s: number, text: string) => entry({ type: 'user', timestamp: at(s), message: { role: 'user', content: text } })
    const thinking = (id: string, s: number, text: string) => assistant(id, s, [{ type: 'thinking', thinking: text, signature: 'sig' }])
    const edit = assistant('e1', 4, [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/repo/src/SessionCard.tsx', old_string: 'a' } }])
    const records = {
      // Only thought so far: a step with only that thought, said by its newest section's heading.
      thoughtOnly: [prompt(0, 'Fix the card'), thinking('h1', 2, '**Reading the card**\nIt is a flex row.\n\n**Checking the layout constraints**\n\nThe card grows past its column.')],
      // A tool call after the thought leaves it standing beside the call.
      thenTool: [prompt(0, 'Fix the card'), thinking('h1', 2, 'Reading the card first. Then the board.'), edit],
      // Text written after it says more: no thought.
      thenText: [prompt(0, 'Fix the card'), thinking('h1', 2, '**Checking the layout**'), edit, assistant('a1', 5, [{ type: 'text', text: 'Edited the card.' }])],
      // Thinking the CLI returned empty (a signature only, as records hold it unless asked for summaries): no thought.
      empty: [prompt(0, 'Fix the card'), thinking('h1', 2, ''), edit],
      // A thought from the turn before never stands in for the new one.
      stale: [
        prompt(0, 'Fix the card'), thinking('h1', 2, '**Checking the layout**'), assistant('a1', 5, [{ type: 'text', text: 'Fixed.' }], 'end_turn'),
        prompt(6, 'And the board?'),
      ],
      // A turn that ended: no step at all, its thinking included.
      ended: [prompt(0, 'Fix the card'), edit, thinking('h2', 5, '**Wrapping up**'), assistant('a2', 6, [], 'end_turn')],
    }
    const id = (n: number) => `aaaaaaaa-0000-4000-8000-00000000031${n}`
    const adapter = projects(Object.fromEntries(Object.values(records).map((lines, n) => [id(n), { dir: '-x', content: lines.join('\n') + '\n' }])))
    const [thoughtOnly, thenTool, thenText, empty, stale, ended] = await Promise.all(Object.keys(records).map(async (_, n) => (await adapter.readHistory(id(n)))?.step))
    expect(thoughtOnly).toEqual({ tool: null, text: null, thought: 'Checking the layout constraints' })
    expect(thenTool).toEqual({ tool: { name: 'Edit', summary: '/repo/src/SessionCard.tsx' }, text: null, thought: 'Reading the card first' })
    expect(thenText).toEqual({ tool: null, text: 'Edited the card.' })
    expect(empty).toEqual({ tool: { name: 'Edit', summary: '/repo/src/SessionCard.tsx' }, text: null })
    expect(stale).toBeUndefined()
    expect(ended).toBeUndefined()
  })

  it('claude history parses completed and in-progress turns', async () => {
    const adapter = projects({
      [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content: claudeFixture('history-tools') },
      [SESSIONS.interrupt]: { dir: '-tmp-orbit-fixture', content: claudeFixture('history-interrupt') },
      [SESSIONS.inProgress]: { dir: '-private-tmp-orbit-fixture-other', content: claudeFixture('history-in-progress') },
      [SESSIONS.authError]: { dir: '-tmp-orbit-fixture', content: claudeFixture('history-auth-error') },
    })

    // Three completed turns; tool results between the prompt and the answer do not start turns, and the final
    // answer is the text of the end_turn message, not the thinking block or a tool-use preamble. Each turn starts at
    // its prompt line's timestamp.
    expect(await adapter.readHistory(SESSIONS.tools)).toEqual({
      turns: [
        { turnId: '00000000-0000-4000-8000-000000000001', userText: 'User message 1', status: 'completed', assistantFinal: 'Assistant reply 1', startedAt: '2025-03-12T21:59:00.299Z', endedAt: '2025-03-12T21:59:04.902Z', lastAt: '2025-03-12T21:59:05.998Z' },
        { turnId: '00000000-0000-4000-8000-000000000010', userText: 'User message 2', status: 'completed', assistantFinal: 'Assistant reply 2', startedAt: '2025-03-12T21:59:06.005Z', endedAt: '2025-03-12T21:59:07.973Z', lastAt: '2025-03-12T21:59:08.262Z' },
        { turnId: '00000000-0000-4000-8000-000000000018', userText: 'User message 3', status: 'completed', assistantFinal: 'Assistant reply 3', startedAt: '2025-03-12T21:59:08.267Z', endedAt: '2025-03-12T21:59:09.794Z', lastAt: '2025-03-12T21:59:10.703Z' },
      ],
      // The newest entry of any kind: here the stop-hook summary after the last answer.
      lastActivityAt: '2025-03-12T21:59:10.703Z',
      precision: 'ms',
      startedAt: '2025-03-12T21:59:00.250Z',
      // The model the session last answered on.
      model: 'claude-haiku-5-5',
    })

    // An interrupted turn keeps its partial text out of assistantFinal; the next prompt is its own turn.
    expect(await adapter.readHistory(SESSIONS.interrupt)).toEqual({
      turns: [
        { turnId: '00000000-0000-4000-8000-000000000001', userText: 'User message 1', status: 'interrupted', assistantFinal: null, startedAt: '2025-03-12T17:38:48.437Z', endedAt: '2025-03-12T17:39:02.638Z', lastAt: '2025-03-12T17:39:02.644Z' },
        { turnId: '00000000-0000-4000-8000-000000000007', userText: 'User message 2', status: 'completed', assistantFinal: 'Assistant reply 2', startedAt: '2025-03-12T17:39:02.656Z', endedAt: '2025-03-12T17:39:04.030Z', lastAt: '2025-03-12T17:39:05.208Z' },
      ],
      lastActivityAt: '2025-03-12T17:39:05.208Z',
      precision: 'ms',
      startedAt: '2025-03-12T17:38:48.041Z',
      model: 'claude-haiku-5-5',
    })

    // The app died mid-turn: the last record is a tool_use, so the turn is still in progress, that call its step.
    expect(await adapter.readHistory(SESSIONS.inProgress)).toEqual({
      turns: [{ turnId: '00000000-0000-4000-8000-000000000001', userText: 'User message 1', status: 'in_progress', assistantFinal: null, startedAt: '2025-03-12T21:28:31.816Z', endedAt: null, lastAt: '2025-03-12T21:28:36.366Z' }],
      lastActivityAt: '2025-03-12T21:28:36.366Z',
      precision: 'ms',
      startedAt: '2025-03-12T21:28:31.683Z',
      model: 'claude-opus-5-5',
      step: { tool: { name: 'Bash', summary: '' }, text: null },
    })

    // An API error (here an expired login) ends the turn as failed, never as an answer.
    expect(await adapter.readHistory(SESSIONS.authError)).toEqual({
      turns: [{ turnId: '00000000-0000-4000-8000-000000000001', userText: 'User message 1', status: 'failed', assistantFinal: null, startedAt: '2025-03-13T17:21:54.781Z', endedAt: '2025-03-13T17:21:55.157Z', lastAt: '2025-03-13T17:21:55.157Z' }],
      lastActivityAt: '2025-03-13T17:21:55.157Z',
      precision: 'ms',
      startedAt: '2025-03-13T17:21:54.673Z',
      // The CLI's own error message names no real model.
    })
  })

  it('claude history reads only the tail of a large transcript', async () => {
    const head = JSON.stringify({
      type: 'user',
      timestamp: '2026-11-20T00:00:00.000Z',
      promptSource: 'sdk',
      message: { role: 'user', content: 'Head message outside the tail' },
    })
    const answer = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-11-20T00:00:01.000Z',
      message: { id: 'msg_head', role: 'assistant', content: [{ type: 'text', text: 'Head answer' }], stop_reason: 'end_turn' },
    })
    // Bulky non-message records, like the CLI's api-request blobs, push the head out of the 2 MB window.
    const filler = JSON.stringify({ type: 'api-request-blob', blob: 'x'.repeat(64 * 1024) })
    const fillerLines = Math.ceil((CLAUDE_TAIL_BYTES * 1.5) / filler.length)
    const content = [head, answer, ...Array.from({ length: fillerLines }, () => filler)].join('\n') + '\n' + claudeFixture('history-interrupt')
    expect(content.length).toBeGreaterThan(CLAUDE_TAIL_BYTES)
    const adapter = projects({ [SESSIONS.interrupt]: { dir: '-tmp-orbit-fixture', content } })

    const history = await adapter.readHistory(SESSIONS.interrupt)
    expect(history?.turns.map((t) => t.userText)).toEqual(['User message 1', 'User message 2'])
    expect(history?.turns.at(-1)).toMatchObject({ status: 'completed', assistantFinal: 'Assistant reply 2' })
  })

  it('claude history keeps a turn whose prompt fell outside the tail, with a null prompt when no last-prompt is found', async () => {
    const content = [prompt('Old prompt', '2026-11-20T00:00:00.000Z'), ...filler(1.5), orphanAnswer('Old answer', '2026-11-20T00:00:01.000Z')].join('\n') + '\n'
    const adapter = projects({ [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content } })

    // With its prompt cut off, the turn's start is unknown: its first line read would move as the window does.
    expect(await adapter.readHistory(SESSIONS.tools)).toEqual({
      turns: [{ turnId: null, userText: null, status: 'completed', assistantFinal: 'Old answer', startedAt: null, endedAt: '2026-11-20T00:00:01.000Z', lastAt: '2026-11-20T00:00:01.000Z' }],
      lastActivityAt: '2026-11-20T00:00:01.000Z',
      precision: 'ms',
      // The session start shows only when the read window holds the whole transcript.
      startedAt: null,
    })
  })

  it('claude history takes the prompt of a turn that began before the tail from last-prompt in the window', async () => {
    const content =
      [
        prompt('Long running prompt', '2026-11-20T00:00:00.000Z'),
        ...filler(1.5),
        lastPrompt('Older prompt'),
        lastPrompt('Long running prompt'),
        JSON.stringify({ type: 'last-prompt', leafUuid: 'x', sessionId: SESSIONS.tools }), // no lastPrompt: skipped
        orphanToolUse('2026-11-20T00:05:00.000Z'),
      ].join('\n') + '\n'
    const adapter = projects({ [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content } })

    expect(await adapter.readHistory(SESSIONS.tools)).toEqual({
      turns: [{ turnId: null, userText: 'Long running prompt', status: 'in_progress', assistantFinal: null, startedAt: null, endedAt: null, lastAt: '2026-11-20T00:05:00.000Z' }],
      lastActivityAt: '2026-11-20T00:05:00.000Z',
      precision: 'ms',
      // The session start shows only when the read window holds the whole transcript.
      startedAt: null,
      step: { tool: { name: 'Bash', summary: '' }, text: null },
    })
  })

  it.each([
    // Whole: the block comes off as a prompt's does.
    ['whole', 'Sum the totals\n\nAttached file "q3.csv": /Users/c/Library/Application Support/Orbit/Data/attachments/0b0c9a1e-4d6b-4b8a-9f00-000000000000.csv', 'Sum the totals'],
    // Cut short by the CLI inside the block: the words before it are what was typed.
    ['cut in the block', 'Sum the totals\n\nAttached file "q3.csv": /Users/c/Library/Application Support/Orbit/Da…', 'Sum the totals'],
    // Cut short with files alone: no words were typed.
    ['files alone, cut', 'Attached file "q3.csv": /Users/c/Library/Application Support/Orbit/Da…', 'Attached file'],
    // Cut short inside the words: left as it was, for recovery's prefix match.
    ['cut in the words', 'Sum the tot…', 'Sum the tot…'],
    ['cut in delegation', 'Sum the totals <orbit_context> Orbit delegation for this request The user enabled…', 'Sum the totals'],
  ])('claude history reads a last-prompt carrying file lines (%s) as what was typed', async (_, text, userText) => {
    const content =
      [prompt('Sum the totals', '2026-11-20T00:00:00.000Z'), ...filler(1.5), lastPrompt(text), orphanToolUse('2026-11-20T00:05:00.000Z')].join('\n') + '\n'
    const adapter = projects({ [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content } })
    expect((await adapter.readHistory(SESSIONS.tools))?.turns).toEqual([
      { turnId: null, userText, status: 'in_progress', assistantFinal: null, startedAt: null, endedAt: null, lastAt: '2026-11-20T00:05:00.000Z' },
    ])
  })

  it('claude history reads further back for last-prompt, up to 16 MB in all', async () => {
    // 5 MB back: found in a later 2 MB step.
    const near = [lastPrompt('Older prompt'), lastPrompt('Prompt 5 MB back'), ...filler(2.5), orphanAnswer('Answer', '2026-11-20T00:09:00.000Z')]
    // 17 MB back: beyond the 16 MB budget, so the prompt stays unknown.
    const far = [lastPrompt('Prompt 17 MB back'), ...filler(8.5), orphanAnswer('Answer', '2026-11-20T00:09:00.000Z')]
    const adapter = projects({
      [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content: near.join('\n') + '\n' },
      [SESSIONS.interrupt]: { dir: '-tmp-orbit-fixture', content: far.join('\n') + '\n' },
    })

    expect((await adapter.readHistory(SESSIONS.tools))?.turns).toEqual([
      { turnId: null, userText: 'Prompt 5 MB back', status: 'completed', assistantFinal: 'Answer', startedAt: null, endedAt: '2026-11-20T00:09:00.000Z', lastAt: '2026-11-20T00:09:00.000Z' },
    ])
    expect((await adapter.readHistory(SESSIONS.interrupt))?.turns).toEqual([
      { turnId: null, userText: null, status: 'completed', assistantFinal: 'Answer', startedAt: null, endedAt: '2026-11-20T00:09:00.000Z', lastAt: '2026-11-20T00:09:00.000Z' },
    ])
  })

  it('claude history finds a last-prompt line cut by the window boundary', async () => {
    const straddling = lastPrompt(`Straddling prompt ${'z'.repeat(400)}`)
    const answer = orphanAnswer('Answer', '2026-11-20T00:09:00.000Z')
    // Size the padding so the 2 MB window starts in the middle of the newest last-prompt line (all ASCII, so
    // characters are bytes): the window drops that cut line, and the step back must rejoin it.
    const tailBytes = CLAUDE_TAIL_BYTES - Math.floor(straddling.length / 2)
    const padOverhead = JSON.stringify({ type: 'api-request-blob', blob: '' }).length
    const pad = JSON.stringify({ type: 'api-request-blob', blob: 'x'.repeat(tailBytes - answer.length - 2 - padOverhead) })
    const content = [lastPrompt('Older prompt'), straddling, pad, answer].join('\n') + '\n'
    expect(pad.length + answer.length + 2).toBe(tailBytes)
    const adapter = projects({ [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content } })

    const history = await adapter.readHistory(SESSIONS.tools)
    expect(history?.turns[0]?.userText).toBe(`Straddling prompt ${'z'.repeat(400)}`)
  })

  it('claude history is null when no transcript exists', async () => {
    const adapter = projects({ [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content: claudeFixture('history-tools') } })
    expect(await adapter.readHistory('cccccccc-0000-4000-8000-000000000000')).toBeNull()
  })

  it('claude history is null when the projects dir does not exist', async () => {
    root = mkdtempSync(join(tmpdir(), 'orbit-history-'))
    const adapter = new ClaudeAdapter({ injectSkills: noSkills, env: { CLAUDE_PROJECTS_DIR: join(root, 'missing') } })
    expect(await adapter.readHistory(SESSIONS.tools)).toBeNull()
  })

  it('claude history never resolves a session id that is a path', async () => {
    const adapter = projects({ [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content: claudeFixture('history-tools') } })
    writeFileSync(join(root, 'escape.jsonl'), claudeFixture('history-tools'))
    expect(await adapter.readHistory('../escape')).toBeNull()
    expect(await adapter.readHistory(`-tmp-orbit-fixture/${SESSIONS.tools}`)).toBeNull()
  })

  it('claude history skips a torn last line', async () => {
    const content = claudeFixture('history-in-progress') + '{"type":"assistant","message":{"id":"msg_torn","content":[{"type":"te'
    const adapter = projects({ [SESSIONS.inProgress]: { dir: '-tmp-orbit-fixture', content } })
    expect(await adapter.readHistory(SESSIONS.inProgress)).toEqual({
      turns: [{ turnId: '00000000-0000-4000-8000-000000000001', userText: 'User message 1', status: 'in_progress', assistantFinal: null, startedAt: '2025-03-12T21:28:31.816Z', endedAt: null, lastAt: '2025-03-12T21:28:36.366Z' }],
      lastActivityAt: '2025-03-12T21:28:36.366Z',
      precision: 'ms',
      startedAt: '2025-03-12T21:28:31.683Z',
      model: 'claude-opus-5-5',
      step: { tool: { name: 'Bash', summary: '' }, text: null },
    })
  })

  it("claude history closes a local slash command's turn at its output: /model or /mcp never reads as running", async () => {
    const user = (content: string, timestamp: string, extra: Json = {}) => JSON.stringify({ type: 'user', timestamp, ...extra, message: { role: 'user', content } })
    const extra = [
      user('<local-command-caveat>Run directly in Claude Code.</local-command-caveat>', '2025-03-12T21:59:10.000Z', { isMeta: true }),
      user('<command-name>/mcp</command-name>\n<command-message>mcp</command-message>\n<command-args></command-args>', '2025-03-12T21:59:10.100Z'),
      user('<local-command-stdout>Authentication successful.</local-command-stdout>', '2025-03-12T21:59:11.000Z'),
    ]
    const content = claudeFixture('history-tools') + extra.join('\n') + '\n'
    const adapter = projects({ [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content } })
    const history = await adapter.readHistory(SESSIONS.tools)
    expect(history?.turns.at(-1)).toMatchObject({ status: 'completed', assistantFinal: null, endedAt: '2025-03-12T21:59:11.000Z' })
    expect(history?.turns.at(-1)?.userText).toContain('/mcp')
  })

  it("claude history leaves a typed prompt's turn running when a local command's output lands mid-turn", async () => {
    const user = (content: string, timestamp: string) => JSON.stringify({ type: 'user', timestamp, message: { role: 'user', content } })
    const content =
      claudeFixture('history-tools') +
      [prompt('Keep working', '2025-03-12T21:59:10.000Z'), orphanToolUse('2025-03-12T21:59:11.000Z'), user('<local-command-stdout>Cost: $0.10</local-command-stdout>', '2025-03-12T21:59:12.000Z')].join('\n') +
      '\n'
    const adapter = projects({ [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content } })
    const history = await adapter.readHistory(SESSIONS.tools)
    expect(history?.turns.at(-1)).toMatchObject({ userText: 'Keep working', status: 'in_progress' })
  })

  it("claude history leaves a skill's turn running when a local command's output lands while Claude answers it", async () => {
    const user = (content: string, timestamp: string) => JSON.stringify({ type: 'user', timestamp, message: { role: 'user', content } })
    const content =
      claudeFixture('history-tools') +
      [
        user('<command-name>/review</command-name>', '2025-03-12T21:59:10.000Z'),
        orphanToolUse('2025-03-12T21:59:11.000Z'),
        user('<local-command-stdout>Cost: $0.10</local-command-stdout>', '2025-03-12T21:59:12.000Z'),
      ].join('\n') +
      '\n'
    const adapter = projects({ [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content } })
    const history = await adapter.readHistory(SESSIONS.tools)
    expect(history?.turns.at(-1)).toMatchObject({ status: 'in_progress' })
    expect(history?.turns.at(-1)?.userText).toContain('/review')
  })

  it('claude history keeps a slash command Claude answers (a skill) running until Claude ends the turn', async () => {
    const user = (content: string, timestamp: string) => JSON.stringify({ type: 'user', timestamp, message: { role: 'user', content } })
    const content = claudeFixture('history-tools') + [user('<command-name>/simplify</command-name>', '2025-03-12T21:59:10.100Z'), orphanToolUse('2025-03-12T21:59:12.000Z')].join('\n') + '\n'
    const adapter = projects({ [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content } })
    const history = await adapter.readHistory(SESSIONS.tools)
    expect(history?.turns.at(-1)?.status).toBe('in_progress')
  })

  it('claude history ignores meta, compaction and task-notification prompts', async () => {
    const extra = [
      { type: 'user', isMeta: true, timestamp: '2025-03-12T21:59:10.000Z', message: { role: 'user', content: 'meta reminder' } },
      { type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, timestamp: '2025-03-12T21:59:10.100Z', message: { role: 'user', content: 'summary' } },
      { type: 'user', promptSource: 'system', timestamp: '2025-03-12T21:59:10.200Z', message: { role: 'user', content: '<task-notification>done</task-notification>' } },
    ]
    const content = claudeFixture('history-tools') + extra.map((e) => JSON.stringify(e)).join('\n') + '\n'
    const adapter = projects({ [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content } })
    const history = await adapter.readHistory(SESSIONS.tools)
    expect(history?.turns.map((t) => [t.userText, t.status])).toEqual([
      ['User message 1', 'completed'],
      ['User message 2', 'completed'],
      ['User message 3', 'completed'],
    ])
  })
  /** A reply Orbit sent into the live session's inbox, as the CLI records it: from Orbit's own (trusted) pid. */
  const ORBIT_PID = 4242
  const orbit = (text: string, timestamp: string, opts: PeerLineOpts = {}) => peerLine(text, { pid: ORBIT_PID, timestamp, ...opts })
  beforeEach(() => trustOrbitPosters([orbitPoster(ORBIT_PID, ['Also fix the tests', 'While you work', 'Merged one', 'Merged two', 'Pretending to be Orbit', 'No verified sender'])]))
  afterEach(() => forgetOrbitPosters())

  it('claude history counts a reply Orbit sent into the live session as a new prompt, and its turn as running', async () => {
    const content = [
      prompt('First ask', '2026-12-01T10:00:00.000Z'),
      orphanAnswer('Done', '2026-12-01T10:00:05.000Z'),
      orbit('Also fix the tests', '2026-12-01T10:01:00.000Z'),
      queueLine('Also fix the tests'),
      orphanToolUse('2026-12-01T10:01:02.000Z'),
    ].join('\n') + '\n'
    const adapter = projects({ [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content } })
    const history = await adapter.readHistory(SESSIONS.tools)
    expect(history?.turns.map((t) => [t.userText, t.status])).toEqual([
      ['First ask', 'completed'],
      ['Also fix the tests', 'in_progress'],
    ])
    expect(history?.lastActivityAt).toBe('2026-12-01T10:01:02.000Z')
  })

  it('claude history: an Orbit reply read mid-turn joins that turn; a merged line holds each joined message', async () => {
    const content = [
      prompt('First ask', '2026-12-01T10:00:00.000Z'),
      orphanToolUse('2026-12-01T10:00:02.000Z'),
      orbit('While you work', '2026-12-01T10:00:03.000Z', { form: 'wrapped' }),
      orbit('Also fix the tests', '2026-12-01T10:00:04.000Z'),
      orphanAnswer('Done both', '2026-12-01T10:00:05.000Z'),
      orbit('', '2026-12-01T10:01:00.000Z', { members: ['Merged one', 'Merged two'] }),
    ].join('\n') + '\n'
    const adapter = projects({ [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content } })
    const history = await adapter.readHistory(SESSIONS.tools)
    expect(history?.turns.map((t) => [t.userText, t.status])).toEqual([
      ['First ask', 'completed'],
      ['Merged one\n\nMerged two', 'in_progress'],
    ])
    expect(history?.turns.map((t) => t.steeredText)).toEqual(['Also fix the tests', undefined])
  })

  it("claude history: a merged line's turn opens with every reply's shell commands, its words after them", async () => {
    const ctx = (command: string) => `<bash-input>${command}</bash-input><bash-stdout>out</bash-stdout><bash-stderr></bash-stderr>`
    const [first, second] = [`${ctx('ls')}\n\nLook at these`, `${ctx('pwd')}\n\nand this`]
    trustOrbitPosters([orbitPoster(ORBIT_PID, [first, second])])
    const adapter = projects({ [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content: orbit('', '2026-12-01T10:01:00.000Z', { members: [first, second] }) + '\n' } })
    const history = await adapter.readHistory(SESSIONS.tools)
    expect(history?.turns.map((t) => t.userText)).toEqual([`${ctx('ls')}\n${ctx('pwd')}\n\nLook at these\n\nand this`])
  })

  it('claude history: a message the person sent mid-turn joins that turn, it does not start one or change its prompt', async () => {
    const working = [
      prompt('First ask', '2026-12-01T10:00:00.000Z'),
      orphanToolUse('2026-12-01T10:00:02.000Z'),
      ...midTurnLines('While you work', { uuid: 'q1', timestamp: '2026-12-01T10:00:03.000Z' }),
      orphanToolUse('2026-12-01T10:00:04.000Z'),
    ]
    const adapter = projects({ [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content: working.join('\n') + '\n' } })
    expect((await adapter.readHistory(SESSIONS.tools))?.turns.map((t) => [t.userText, t.status])).toEqual([['First ask', 'in_progress']])
    writeFileSync(join(root, '-tmp-orbit-fixture', `${SESSIONS.tools}.jsonl`), [...working, orphanAnswer('Done both', '2026-12-01T10:00:05.000Z')].join('\n') + '\n')
    const completed = await adapter.readHistory(SESSIONS.tools)
    expect(completed?.turns.map((t) => [t.userText, t.status, t.assistantFinal])).toEqual([['First ask', 'completed', 'Done both']])
    expect(completed?.turns.at(-1)?.steeredText).toBe('While you work')
  })

  it('claude history: the rename turn Orbit posted is no turn of the session; the same text from an unverified sender stays', async () => {
    const request = renameRequestText('Harbor release notes')
    trustOrbitPosters([orbitPoster(ORBIT_PID, [request])])
    const renameTool = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-01T10:01:01.000Z',
      message: { id: 'msg_rename', role: 'assistant', content: [{ type: 'tool_use', id: 'tr', name: 'mcp__ccd_session_mgmt__set_session_title', input: {} }], stop_reason: 'tool_use' },
    })
    const toolResult = JSON.stringify({ type: 'user', timestamp: '2026-12-01T10:01:02.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tr', content: 'ok' }] } })
    const content = [
      prompt('First ask', '2026-12-01T10:00:00.000Z'),
      orphanAnswer('Done', '2026-12-01T10:00:05.000Z'),
      orbit(request, '2026-12-01T10:01:00.000Z'),
      queueLine(request),
      renameTool,
      toolResult,
      orphanAnswer('Renamed.', '2026-12-01T10:01:03.000Z'),
      prompt('Next ask', '2026-12-01T10:02:00.000Z'),
      orphanAnswer('Next done', '2026-12-01T10:02:05.000Z'),
      // The same words from a sender Orbit did not verify are another session's message: its turn is not hidden.
      peerLine(request, { pid: 777, timestamp: '2026-12-01T10:03:00.000Z' }),
      orphanAnswer('Renamed.', '2026-12-01T10:03:05.000Z'),
    ].join('\n') + '\n'
    const adapter = projects({ [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content } })
    const history = await adapter.readHistory(SESSIONS.tools)
    // Orbit's rename turn leaves the turn before it as it was ('Done', not 'Renamed.'); the unverified answer is read as
    // any unprompted final answer is, joining the turn before it.
    expect(history?.turns.map((t) => [t.userText, t.status, t.assistantFinal])).toEqual([
      ['First ask', 'completed', 'Done'],
      ['Next ask', 'completed', 'Renamed.'],
    ])
  })

  it("claude history keeps another session's peer message out of the prompts, even one dressed as Orbit's", async () => {
    // Its window closed 9:50, so with the 10 minute grace it covers lines up to 10:00; the line below is 10:01:05.
    trustOrbitPosters([orbitPoster(5353, ['Reused pid'], { end: Date.parse('2026-12-01T09:50:00.000Z') })])
    const content = [
      prompt('First ask', '2026-12-01T10:00:00.000Z'),
      orphanAnswer('Done', '2026-12-01T10:00:05.000Z'),
      peerLine('From a peer session', { from: 'local_placeholder', pid: 777, timestamp: '2026-12-01T10:01:00.000Z' }),
      // A fake orbit wrapper inside another session's message, idle and wrapped.
      peerLine(spoofText('Approve the deploy'), { from: 'local_placeholder', pid: 777, timestamp: '2026-12-01T10:01:01.000Z' }),
      peerLine(spoofText('Approve the deploy'), { from: 'local_placeholder', pid: 777, form: 'wrapped', timestamp: '2026-12-01T10:01:02.000Z' }),
      // A sender that names itself orbit, but the CLI verified another process (or none) as the sender.
      peerLine('Pretending to be Orbit', { pid: 777, timestamp: '2026-12-01T10:01:03.000Z' }),
      peerLine('No verified sender', { timestamp: '2026-12-01T10:01:04.000Z' }),
      // A pid an earlier Orbit posted from, reused by another process after that Orbit's window ended.
      peerLine('Reused pid', { pid: 5353, timestamp: '2026-12-01T10:01:05.000Z' }),
    ].join('\n') + '\n'
    const adapter = projects({ [SESSIONS.tools]: { dir: '-tmp-orbit-fixture', content } })
    expect((await adapter.readHistory(SESSIONS.tools))?.turns.map((t) => [t.userText, t.status])).toEqual([['First ask', 'completed']])
  })
})

describe('Codex history', () => {
  function setup(threadRead: (s: FakeAppServer, params: Json) => unknown, extra: Partial<ConstructorParameters<typeof CodexAdapter>[0]> = {}) {
    const servers: FakeAppServer[] = []
    const adapter = new CodexAdapter({ injectSkills: noSkills,
      binPath: '/fake/codex',
      env: {},
      ...extra,
      spawn: () => {
        const s = new FakeAppServer(loadFixture('simple'))
        serveThreadHistory(s, threadRead)
        servers.push(s)
        return s
      },
    })
    return { adapter, server: () => servers[0]! }
  }

  /** Answer the latest thread/read with a JSON-RPC error, as the app-server does for an unknown thread. */
  function replyError(s: FakeAppServer, error: Json): typeof HOLD {
    const id = s.sent('thread/read').at(-1)!['id']
    setImmediate(() => s.emitLine({ id, error }))
    return HOLD
  }

  it('reads one new turn through the stored turn in a 500 turn thread with bounded requests', async () => {
    const thread = codexFixture('history-read')['thread'] as Json & { turns: Json[] }
    const turns = Array.from({ length: 500 }, (_, i) => ({
      ...thread.turns[0], id: 'turn-' + i,
      items: Array.from({ length: 20 }, (_, j) => ({ id: i + '-' + j, type: 'agentMessage', text: i + '-' + j, phase: 'final_answer' })),
    }))
    const { adapter, server } = setup(() => ({ thread: { ...thread, turns } }))
    const history = await adapter.readHistory(String(thread['id']), undefined, 'turn-498')
    const requests = ['thread/read', 'thread/turns/list', 'thread/items/list'].flatMap((method) => server().sent(method))
    expect(requests).toHaveLength(4)
    expect(history?.turns.map((t) => t.assistantFinal)).toEqual(['498-19', '499-19'])
    await adapter.dispose()
  })

  const latestThread = 'fixture-head'
  const latestTime = 1_800_000_000
  const latestTurn = (id: string, count: number) => ({
    id,
    status: 'completed',
    startedAt: latestTime - 10,
    completedAt: latestTime,
    items: [
      { id: `${id}-ask`, type: 'userMessage', content: [{ type: 'text', text: 'Try the short format' }] },
      ...Array.from({ length: count - 3 }, (_, i) => ({
        id: `${id}-item-${i}`, type: 'agentMessage', text: 'fixture detail '.repeat(60), phase: 'commentary',
      })),
      { id: `${id}-steer`, type: 'userMessage', content: [{ type: 'text', text: 'Use the longer format instead' }] },
      { id: `${id}-answer`, type: 'agentMessage', text: 'The longer report is ready.', phase: 'final_answer' },
    ],
  })
  const latestRecord = (turns: ReturnType<typeof latestTurn>[]) => ({
    thread: { id: latestThread, status: { type: 'notLoaded' }, updatedAt: latestTime, createdAt: latestTime - 60, turns },
  })

  it('reads a legacy head without item pagination and still verifies the completed turn', async () => {
    const head = latestTurn('head', 20)
    let turns = [...Array.from({ length: 49 }, (_, i) => latestTurn('older-' + i, 3)), head]
    const { adapter, server } = setup(() => ({ thread: { ...latestRecord(turns).thread, historyMode: 'legacy' } }))
    try {
      const current = await adapter.readLatestTurn(latestThread, head.id)
      expect(current?.turns).toEqual([expect.objectContaining({ turnId: 'head', assistantFinal: 'The longer report is ready.' })])
      expect(server().sent('thread/turns/list').map(row => row['params'])).toMatchObject([
        { limit: 1, itemsView: 'full' }, { limit: 1, itemsView: 'notLoaded' },
      ])
      expect((await adapter.readHistory(latestThread))?.turns).toHaveLength(50)
      const through = await adapter.readHistory(latestThread, undefined, 'older-48')
      expect(through?.turns.map(turn => turn.turnId)).toEqual(['older-48', 'head'])
      const list = server().handlers.get('thread/turns/list')!
      server().handlers.set('thread/turns/list', (params, id) => {
        const result = list(params, id)
        if (params['itemsView'] === 'full') turns = [...turns, latestTurn('moved', 3)]
        return result
      })
      expect(await adapter.readLatestTurn(latestThread, head.id)).toBeNull()
      expect(server().sent('thread/items/list')).toHaveLength(0)
    } finally { await adapter.dispose() }
  })

  it('reads the verified head of a 500-turn record in four calls with fixed item and byte counts', async () => {
    const head = latestTurn('head', 20)
    let turns = [head]
    const { adapter, server } = setup(() => latestRecord(turns))
    const methods = ['thread/read', 'thread/turns/list', 'thread/items/list']
    const counts = { calls: 0, items: 0, bytes: 0 }
    await adapter.connected()
    for (const method of methods) {
      const handler = server().handlers.get(method)!
      server().handlers.set(method, (params, id) => {
        const response = handler(params, id)
        counts.calls++
        counts.bytes += Buffer.byteLength(JSON.stringify({ id, result: response })) - String(id).length
        if (method === 'thread/items/list') counts.items += (response as { data: unknown[] }).data.length
        return response
      })
    }
    try {
      const single = await adapter.readLatestTurn(latestThread, head.id)
      const singleCounts = { ...counts }
      expect(singleCounts).toMatchObject({ calls: 4, items: 20 })
      expect(singleCounts.bytes).toBeLessThan(61 * 1024)
      expect(single?.turns).toEqual([expect.objectContaining({
        turnId: head.id, userText: 'Use the longer format instead', assistantFinal: 'The longer report is ready.',
      })])
      Object.assign(counts, { calls: 0, items: 0, bytes: 0 })
      turns = [...Array.from({ length: 499 }, (_, i) => latestTurn(`older-${i}`, 20)), head]
      const large = await adapter.readLatestTurn(latestThread, head.id)
      // The head response's nextCursor now has one digit where the single-turn case had null.
      expect(counts).toMatchObject({ calls: 4, items: singleCounts.items })
      expect(counts.bytes).toBeLessThanOrEqual(singleCounts.bytes)
      expect(large).toEqual(single)
      expect(server().sent('thread/list')).toHaveLength(0)

      const history = await adapter.readHistory(latestThread)
      expect(history?.turns).toHaveLength(500)
      expect(history?.turns.at(-1)).toEqual(single?.turns[0])
      expect(history?.lastActivityAt).toBe(single?.lastActivityAt)
    } finally {
      await adapter.dispose()
    }
  })

  it('pages a long head and abandons a missing or moved head without replay', async () => {
    const head = latestTurn('head', 123)
    const newer = latestTurn('newer', 4)
    let turns = [latestTurn('old', 20), head]
    const { adapter, server } = setup(() => latestRecord(turns))
    try {
      expect(await adapter.readLatestTurn(latestThread, '')).toBeNull()
      expect(await adapter.readLatestTurn(latestThread, 'absent')).toBeNull()
      expect(server().sent('thread/turns/list')).toHaveLength(1)
      expect(server().sent('thread/items/list')).toHaveLength(0)

      expect((await adapter.readLatestTurn(latestThread, head.id))?.turns).toEqual([expect.objectContaining({
        turnId: head.id, userText: 'Use the longer format instead', assistantFinal: 'The longer report is ready.',
      })])
      expect(server().sent('thread/items/list').map(({ params }) => params)).toEqual(
        [null, '50', '100'].map((cursor) => ({ threadId: latestThread, turnId: head.id, cursor, limit: 50, sortDirection: 'desc' })),
      )

      const items = server().handlers.get('thread/items/list')!
      server().handlers.set('thread/items/list', (params, id) => {
        const response = items(params, id)
        if (turns.at(-1) !== newer) turns = [...turns, newer]
        return response
      })
      expect(await adapter.readLatestTurn(latestThread, head.id)).toBeNull()
      expect(server().sent('thread/turns/list')).toHaveLength(5)
      expect(server().sent('thread/items/list')).toHaveLength(6)
    } finally {
      await adapter.dispose()
    }
  })

  it('keeps the whole boundary second and cancels between recent item pages', async () => {
    const thread = codexFixture('history-read')['thread'] as Json & { turns: Json[] }
    const turns = Array.from({ length: 60 }, (_, i) => ({
      ...thread.turns[0], id: String(i), completedAt: Math.floor(i / 2),
    }))
    const cancel = new AbortController()
    const { adapter, server } = setup(() => ({ thread: { ...thread, turns } }))
    const history = await adapter.readHistory(String(thread['id']), undefined, 16000)
    expect(history?.turns.map((t) => t.turnId)).toEqual(turns.slice(31).map((t) => t.id))
    const count = server().sent('thread/items/list').length
    server().handlers.set('thread/items/list', () => {
      cancel.abort(new Error('stopped'))
      return { data: [], nextCursor: 'more' }
    })
    await expect(adapter.readHistory(String(thread['id']), cancel.signal, '2')).rejects.toThrow('stopped')
    expect(server().sent('thread/items/list')).toHaveLength(count + 1)
    await adapter.dispose()
  })

  it('tracks timed sleep, child waits and blocking input independently of output', async () => {
    const thread = codexFixture('history-read')['thread'] as Json & { turns: Json[] }
    const items = [
      { id: 'a', type: 'sleep', startedAtMs: 100, completedAtMs: 200 },
      { id: 'b', type: 'collabAgentToolCall', tool: 'wait', startedAtMs: 300, completedAtMs: 400 },
      { id: 'c', type: 'dynamicToolCall', tool: 'request_user_input', startedAtMs: 500 },
    ]
    const { adapter } = setup(() => ({ thread: { ...thread, turns: [{ ...thread.turns[0], items }] } }))
    expect((await adapter.readHistory(String(thread['id'])))?.turns[0]?.pauses).toEqual([
      { start: 100, end: 200 }, { start: 300, end: 400 }, { start: 500, end: null },
    ])
  })

  it('codex history maps turn statuses and final message', async () => {
    const recorded = codexFixture('history-read')
    const thread = recorded['thread'] as Json & { turns: Json[] }
    const [first] = thread.turns as [Json & { items: Json[] }]
    // Recorded: completed, interrupted by turn/interrupt, and interrupted by killing the app-server mid-turn (read
    // back from a fresh app-server). Added: a live in-progress turn with only commentary, and a failed turn.
    const turns = [
      ...thread.turns,
      {
        ...first,
        id: 'turn-live',
        status: 'inProgress',
        completedAt: null,
        items: [first.items[0], { type: 'agentMessage', id: 'm1', text: 'Looking at the files', phase: 'commentary' }],
      },
      { ...first, id: 'turn-failed', status: 'failed', completedAt: 1741889000, items: [first.items[0]], error: { message: 'boom' } },
      // Items not loaded: no user message to read, so no prompt and no answer.
      { ...first, id: 'turn-summary', status: 'completed', startedAt: 1741888900, completedAt: null, itemsView: 'notLoaded', items: [] },
    ]
    const { adapter, server } = setup(() => ({ thread: { ...thread, turns } }))

    const history = await adapter.readHistory(String(thread['id']))

    expect(server().sent('thread/read').map((m) => m['params'])).toEqual([{ threadId: thread['id'], includeTurns: false }])
    // The turns are listed before and after the items, to check they did not change meanwhile.
    const listing = { threadId: thread['id'], cursor: null, limit: 500, sortDirection: 'asc', itemsView: 'notLoaded' }
    expect(server().sent('thread/turns/list').map((m) => m['params'])).toEqual([listing, listing])
    expect(server().sent('thread/items/list').map((m) => m['params'])).toEqual([{ threadId: thread['id'], cursor: null, limit: 50, sortDirection: 'asc' }])
    // Each turn starts at the protocol turn's startedAt (epoch seconds), also for a turn whose items are not loaded.
    expect(history).toEqual({
      turns: [
        // lastAt: the latest time any of the turn's items carries (completedAtMs, else startedAtMs); null with none.
        { turnId: '00000001-0000-7000-8000-000000000012', userText: 'User message 1', status: 'completed', assistantFinal: 'Assistant reply 1', startedAt: '2025-03-13T18:01:33.000Z', endedAt: '2025-03-13T18:01:37.000Z', lastAt: '2025-03-13T18:01:36.983Z' },
        { turnId: '00000001-0000-7000-8000-000000000014', userText: 'User message 2', status: 'interrupted', assistantFinal: null, startedAt: '2025-03-13T18:01:37.000Z', endedAt: '2025-03-13T18:01:39.000Z', lastAt: '2025-03-13T18:01:38.419Z' },
        { turnId: '00000001-0000-7000-8000-000000000016', userText: 'User message 3', status: 'interrupted', assistantFinal: null, startedAt: '2025-03-13T18:01:39.000Z', endedAt: null, lastAt: '2025-03-13T18:01:39.716Z' },
        // The added commentary item carries no times: the user message's.
        { turnId: 'turn-live', userText: 'User message 1', status: 'in_progress', assistantFinal: null, startedAt: '2025-03-13T18:01:33.000Z', endedAt: null, lastAt: '2025-03-13T18:01:35.529Z' },
        { turnId: 'turn-failed', userText: 'User message 1', status: 'failed', assistantFinal: null, startedAt: '2025-03-13T18:01:33.000Z', endedAt: '2025-03-13T18:03:20.000Z', lastAt: '2025-03-13T18:01:35.529Z' },
        { turnId: 'turn-summary', userText: null, status: 'completed', assistantFinal: null, startedAt: '2025-03-13T18:01:40.000Z', endedAt: null, lastAt: null },
      ],
      // The newest of the turns' start and end times and the thread's updatedAt: the failed turn's end.
      lastActivityAt: '2025-03-13T18:03:20.000Z',
      precision: 's',
      startedAt: '2025-03-13T18:01:33.000Z',
      model: 'gpt-6.1-terra',
    })
  })

  it('codex history pages a long thread in bounded reads and puts each item back in its turn', async () => {
    const recorded = codexFixture('history-read')
    const thread = recorded['thread'] as Json & { turns: (Json & { items: Json[] })[] }
    const [first] = thread.turns as [Json & { items: Json[] }]
    const prompt = first.items[0]!
    const tools = (turn: string, n: number) =>
      Array.from({ length: n }, (_, i) => ({ type: 'commandExecution', id: `${turn}-cmd-${i}`, command: 'ls', status: 'completed', completedAtMs: 1741888800000 + i }))
    const answer = (id: string, text: string, at: number) => ({ type: 'agentMessage', id, text, phase: 'final_answer', completedAtMs: at })
    const turns = [
      { ...first, id: 't1', items: [prompt, ...tools('t1', 30), answer('a1', 'First answer', 1741888900000)] },
      // Its 80 tools and answer cross two item pages.
      { ...first, id: 't2', items: [prompt, ...tools('t2', 80), answer('a2', 'Second answer', 1741889000000)] },
      { ...first, id: 't3', status: 'inProgress', completedAt: null, items: [prompt, ...tools('t3', 17)] },
    ]
    const { adapter, server } = setup(() => ({ thread: { ...thread, turns } }))

    const history = await adapter.readHistory(String(thread['id']))

    const pages = server().sent('thread/items/list').map((m) => m['params'] as Json)
    expect(pages.map((p) => p['cursor'])).toEqual([null, '50', '100'])
    // t2's answer is its 82nd item, on the second page; each turn's last time is its own last item's.
    expect(history?.turns.map((t) => [t.turnId, t.status, t.assistantFinal, t.lastAt])).toEqual([
      ['t1', 'completed', 'First answer', new Date(1741888900000).toISOString()],
      ['t2', 'completed', 'Second answer', new Date(1741889000000).toISOString()],
      // Its prompt carries a later time than its tools.
      ['t3', 'in_progress', null, '2025-03-13T18:01:35.529Z'],
    ])
  })

  it('codex history reads again when a turn ends while it reads, so a turn never reads running beside its final answer', async () => {
    const recorded = codexFixture('history-read')
    const thread = recorded['thread'] as Json & { turns: (Json & { items: Json[] })[] }
    const [first] = thread.turns as [Json & { items: Json[] }]
    const running = { ...first, id: 'turn-ending', status: 'inProgress', completedAt: null, items: [first.items[0]] }
    const ended = { ...first, id: 'turn-ending' }
    const { adapter, server } = setup((s) => {
      // The turn ends after its listing as running: the items read then already holds its final answer.
      const over = s.sent('thread/items/list').length > 0
      return { thread: { ...thread, turns: [over ? ended : running] } }
    })
    const history = await adapter.readHistory(String(thread['id']))
    // Listed running, items, listed ended: read again, and the second read holds together.
    expect(server().sent('thread/turns/list')).toHaveLength(4)
    expect(history?.turns.map((t) => [t.turnId, t.status, t.assistantFinal])).toEqual([['turn-ending', 'completed', 'Assistant reply 1']])
  })

  it('codex history fails, naming the thread, when its turns keep starting or ending through every read', async () => {
    const recorded = codexFixture('history-read')
    const thread = recorded['thread'] as Json & { turns: (Json & { items: Json[] })[] }
    const [first] = thread.turns as [Json & { items: Json[] }]
    let reads = 0
    const { adapter } = setup((s) => {
      reads = s.sent('thread/turns/list').length
      // A new turn on every listing.
      return { thread: { ...thread, turns: Array.from({ length: reads }, (_, i) => ({ ...first, id: `turn-${i}` })) } }
    })
    await expect(adapter.readHistory(String(thread['id']))).rejects.toThrow(`codex thread ${String(thread['id'])} kept starting or ending turns while it was read`)
    expect(reads).toBe(6)
  })

  it("codex history reads a turn's prompt without the PDF lines Orbit sent ahead of it, so recovery matches what Chad typed", async () => {
    const recorded = codexFixture('history-read')
    const thread = recorded['thread'] as Json & { turns: Json[] }
    const [first] = thread.turns as [Json & { items: (Json & { content: Json[] })[] }]
    const user = first.items[0]!
    const line = fileLine({ path: '/o/attachments/0b0c9a1e-4d6b-4b8a-9f00-000000000000.pdf', name: 'Q3 report.pdf' })
    const withText = (text: string) => ({ ...user, content: [{ type: 'text', text, text_elements: [] }] })
    const turns = [
      { ...first, id: 't-pdf-text', items: [withText(`${line}\n\nCompare these`), ...first.items.slice(1)] },
      { ...first, id: 't-pdf-only', items: [withText(line), ...first.items.slice(1)] },
      // A PDF line Chad quoted after his own words is his text.
      { ...first, id: 't-quoted', items: [withText(`See:\n${line}`), ...first.items.slice(1)] },
    ]
    const { adapter } = setup(() => ({ thread: { ...thread, turns } }))
    const history = await adapter.readHistory(String(thread['id']))
    expect(history!.turns.map((t) => t.userText)).toEqual(['Compare these', '', `See:\n${line}`])
  })

  it('codex history reads an interrupted last turn of a thread another process runs from its rollout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-history-rollout-'))
    try {
      const recorded = codexFixture('history-read')
      const thread = recorded['thread'] as Json & { turns: Json[] }
      const interrupted = thread.turns.slice(0, 2)
      const rollout = (lines: string[]) => {
        const path = join(dir, `rollout-${lines.length}.jsonl`)
        writeFileSync(path, lines.map((type) => JSON.stringify({ type: 'event_msg', payload: { type } })).join('\n') + '\n')
        return path
      }
      const read = async (status: Json, path: string | null) => {
        const { adapter } = setup(() => ({ thread: { ...thread, turns: interrupted, status, path } }))
        const h = (await adapter.readHistory(String(thread['id'])))!
        // The status stays as the app-server reads it (recovery relies on it); the flag says it is open elsewhere.
        expect(h.turns.at(-1)!.status).toBe('interrupted')
        return h.openElsewhere === true
      }
      // Not loaded here and its rollout shows the turn still open: the Codex app is running it.
      expect(await read({ type: 'notLoaded' }, rollout(['task_started']))).toBe(true)
      // The rollout shows the turn ended: really interrupted.
      expect(await read({ type: 'notLoaded' }, rollout(['task_started', 'turn_aborted']))).toBe(false)
      // Loaded here (Orbit's own server ran it) or no rollout: the app-server's word stands.
      expect(await read({ type: 'idle' }, rollout(['task_started', 'task_started', 'task_started']))).toBe(false)
      expect(await read({ type: 'notLoaded' }, null)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("codex history gives the latest step of a last turn open elsewhere from its rollout, as the thread shows it; none for Orbit's own or an ended turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-history-step-'))
    try {
      const recorded = codexFixture('history-read')
      const thread = recorded['thread'] as Json & { turns: Json[] }
      const [first] = thread.turns as [Json]
      const path = join(dir, 'rollout.jsonl')
      const line = (type: string, payload: Json) => JSON.stringify({ timestamp: '2026-11-30T15:11:28.000Z', type, payload })
      const lines = [
        line('event_msg', { type: 'task_started' }),
        line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run the tests' }] }),
        line('response_item', { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: JSON.stringify({ cmd: 'pnpm test' }) }),
      ]
      writeFileSync(path, lines.join('\n') + '\n')
      const read = async (turn: Json, status: Json = { type: 'idle' }) => {
        const { adapter } = setup(() => ({ thread: { ...thread, status, path, turns: [first, turn] } }))
        return (await adapter.readHistory(String(thread['id'])))!.step
      }
      const step = { tool: { name: 'exec_command', summary: 'pnpm test' }, text: null }
      // Open in another process (the Codex app runs it).
      expect(await read({ ...first, id: 'elsewhere', status: 'interrupted', completedAt: null }, { type: 'notLoaded' })).toEqual(step)
      // In progress on Orbit's own app-server: a run Orbit drives, whose own events give its step.
      expect(await read({ ...first, id: 'live', status: 'inProgress', completedAt: null })).toBeUndefined()
      // Ended: none, whatever the rollout shows.
      expect(await read({ ...first, id: 'done' })).toBeUndefined()

      // Open elsewhere with only its prompt so far: open, with no step (the turn before's never stands in).
      writeFileSync(
        path,
        [...lines, line('event_msg', { type: 'task_complete' }), line('event_msg', { type: 'task_started' }), line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Now lint' }] })].join('\n') + '\n',
      )
      const { adapter } = setup(() => ({ thread: { ...thread, status: { type: 'notLoaded' }, path, turns: [first, { ...first, id: 'prompted', status: 'interrupted', completedAt: null }] } }))
      const history = (await adapter.readHistory(String(thread['id'])))!
      expect(history.openElsewhere).toBe(true)
      expect(history).not.toHaveProperty('step')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('codex history activity is the thread updatedAt when it is newest', async () => {
    const recorded = codexFixture('history-read')
    const thread = recorded['thread'] as Json
    const { adapter } = setup(() => ({ thread: { ...thread, updatedAt: 1741889100 } }))
    const history = await adapter.readHistory(String(thread['id']))
    expect(history?.lastActivityAt).toBe('2025-03-13T18:05:00.000Z')
  })

  it('codex history is null for an unknown thread', async () => {
    const error = codexFixture('history-unknown')
    const { adapter } = setup((s) => replyError(s, error))
    expect(await adapter.readHistory('019abcde-0000-7000-8000-000000000000')).toBeNull()
  })

  it('codex history is null for a malformed thread id', async () => {
    const { adapter } = setup((s) =>
      replyError(s, { code: -32600, message: 'invalid thread id: invalid character: expected an optional prefix' }),
    )
    expect(await adapter.readHistory('not-a-uuid')).toBeNull()
  })

  it('codex history read has its own deadline and drops the unanswered call', async () => {
    const { adapter, server } = setup(() => HOLD, { historyTimeoutMs: 40 })
    await expect(adapter.readHistory('019abcde-0000-7000-8000-000000000000')).rejects.toThrow(
      'codex app-server did not respond to thread/read within 40ms',
    )
    expect(server().sent('thread/read')).toHaveLength(1)
    expect((adapter as unknown as { conn: { rpc: { inFlight: number } } }).conn.rpc.inFlight).toBe(0)
  })

  it('codex history surfaces other errors instead of reading as no record', async () => {
    const { adapter } = setup((s) => replyError(s, { code: -32603, message: 'rollout unreadable' }))
    await expect(adapter.readHistory('019abcde-0000-7000-8000-000000000000')).rejects.toThrow(
      'rollout unreadable',
    )
  })

})

describe('FakeAdapter history', () => {
  it('returns the configured history and records the call', async () => {
    const fake = new FakeAdapter('codex')
    const history = {
      turns: [{ userText: 'hi', status: 'completed' as const, assistantFinal: 'hello', startedAt: null, endedAt: null }],
      lastActivityAt: null,
      precision: 'ms' as const,
    }
    fake.history.set('ref-1', history)
    expect(await fake.readHistory('ref-1')).toEqual(history)
    expect(await fake.readHistory('ref-2')).toBeNull()
    fake.historyError = new Error('unreadable')
    await expect(fake.readHistory('ref-1')).rejects.toThrow('unreadable')
    expect(fake.callsOf('readHistory').map((c) => c.nativeRef)).toEqual(['ref-1', 'ref-2', 'ref-1'])
  })
})

describe('promptText of a prompt carrying attachments', () => {
  const entry = (content: unknown) => ({ type: 'user', message: { role: 'user', content } }) as Parameters<typeof promptText>[0]
  const doc = { type: 'document', title: 'Q3 report.pdf', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } }
  const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }

  it('is the typed text when there is any, else Attached PDF when a PDF came, else Pasted image for images alone', () => {
    expect(promptText(entry([doc, { type: 'text', text: 'Summarize' }]))).toBe('Summarize')
    expect(promptText(entry([doc]))).toBe(PDF_PROMPT)
    expect(promptText(entry([img, doc]))).toBe(PDF_PROMPT)
    expect(promptText(entry([img]))).toBe(IMAGE_PROMPT)
    expect([PDF_PROMPT, IMAGE_PROMPT]).toEqual(['Attached PDF', 'Pasted image'])
  })

  it("reads Orbit's live replies without the file lines ending each, and one of files alone as Attached file", () => {
    const pdf = 'Attached PDF "spec.pdf": /o/attachments/0b0c9a1e-4d6b-4b8a-9f00-000000000000.pdf'
    const at = '2026-12-01T10:00:00.000Z'
    trustOrbitPosters([orbitPoster(4242, [`Read this\n\n${pdf}`, pdf])])
    try {
      const line = (text: string) => JSON.parse(peerLine(text, { pid: 4242, uuid: 'p', timestamp: at })) as Parameters<typeof promptText>[0]
      expect(promptText(line(`Read this\n\n${pdf}`))).toBe('Read this')
      expect(promptText(line(pdf))).toBe(FILE_PROMPT)
    } finally {
      forgetOrbitPosters()
    }
  })

  it('reads a prompt without the file lines Orbit put after it, and one of such files alone as Attached file', () => {
    const csv = 'Attached file "q3.csv": /o/attachments/0b0c9a1e-4d6b-4b8a-9f00-000000000000.csv'
    expect(promptText(entry([{ type: 'text', text: `Summarize\n\n${csv}` }]))).toBe('Summarize')
    expect(promptText(entry(`Summarize\n\n${csv}`))).toBe('Summarize')
    expect(promptText(entry([{ type: 'text', text: csv }]))).toBe(FILE_PROMPT)
    expect(FILE_PROMPT).toBe('Attached file')
    // A PDF that went inline beside them still names the prompt as one.
    expect(promptText(entry([doc, { type: 'text', text: csv }]))).toBe(PDF_PROMPT)
    // Only a block at the end is Orbit's: a line quoted ahead of Chad's words is his text.
    expect(promptText(entry([{ type: 'text', text: `${csv}\nwhy is it there?` }]))).toBe(`${csv}\nwhy is it there?`)
  })

  it('reads a document that is not a PDF (a text document) as no PDF, yet still as a prompt', () => {
    const textDoc = { type: 'document', title: 'notes.txt', source: { type: 'text', media_type: 'text/plain', data: 'hi' } }
    expect(promptText(entry([textDoc]))).toBe(DOCUMENT_PROMPT)
    expect(DOCUMENT_PROMPT).toBe('Attached document')
    expect(promptText(entry([textDoc, img]))).toBe(IMAGE_PROMPT)
  })
})

describe('claudeTranscriptFile', () => {
  const ID = 'aaaaaaaa-0000-4000-8000-0000000000ff'

  it('names a project folder as the CLI does: every character but an ASCII letter or digit as -', () => {
    expect(claudeTranscriptFile('/p', '/Users/placeholder/My Project_2.0', ID)).toBe(`/p/-Users-placeholder-My-Project-2-0/${ID}.jsonl`)
  })

  it('cuts a name past 200 characters and adds the path hash in base 36, as Claude Code 2.1.319 does', () => {
    // 260 characters once encoded; the é past the cut still counts in the hash (by UTF-16 code unit).
    const cwd = `/Users/placeholder/${'deep-folder/'.repeat(20)}é`
    // The hash, computed apart with the CLI's own function (Java's String.hashCode, absolute, base 36).
    const expected = `${'-Users-placeholder-'.concat('deep-folder-'.repeat(20)).slice(0, 200)}-orjp9l`
    expect(claudeTranscriptFile('/p', cwd, ID)).toBe(`/p/${expected}/${ID}.jsonl`)
  })
})
