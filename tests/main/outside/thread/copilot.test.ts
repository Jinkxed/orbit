import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { copilotSource } from '../../../../src/main/outside/sources/copilot'
import { parseCopilotThread } from '../../../../src/main/outside/thread/copilot'
import { readThreadRecord } from '../../../../src/main/outside/thread/tail'

const SESSION = 'cccccccc-0000-4000-8000-000000000001'
const TIME = '2026-01-01T12:00:00.000Z'
const event = (id: string, type: string, data: object = {}) => JSON.stringify({ id, type, timestamp: TIME, data }) + '\n'
const header = (version = 1) => event('start', 'session.start', { sessionId: SESSION, version })
const prompt = (id: string, content: string) => event(id, 'user.message', { content, transformedContent: 'internal prompt' })
const begin = (interactionId: string) => event(`${interactionId}-start`, 'assistant.turn_start', { interactionId, turnId: '0' })
const end = (id: string) => event(`${id}-end`, 'assistant.turn_end', { turnId: '0' })

let home: string
let path: string
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-copilot-thread-')))
  path = join(home, 'session-state', SESSION, 'events.jsonl')
  mkdirSync(dirname(path), { recursive: true })
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

it('renders the recorded conversation and tool targets without exposing provider internals', async () => {
  const edit = { toolCallId: 'call-edit', name: 'edit', arguments: { path: 'example.txt', old_str: 'private contents' } }
  const connector = {
    toolCallId: 'call-connector', name: 'fixture-check', mcpToolName: 'check',
    mcpServerName: 'fixture', arguments: { path: 'private connector input' },
  }
  writeFileSync(path, [
    header(),
    event('instructions', 'system.message', { content: 'internal instructions' }),
    prompt('user', 'Change the example.\n\n<orbit_context>internal context</orbit_context>'),
    begin('first'),
    event('progress', 'assistant.message', {
      content: 'I’ll check the file.', reasoningText: 'hidden reasoning', turnId: '0', toolRequests: [edit, connector],
    }),
    event('duplicate', 'tool.execution_start', { ...edit, toolName: 'edit' }),
    event('connector-start', 'tool.execution_start', { ...connector, toolName: 'fixture-check' }),
    event('permission', 'permission.requested', { content: 'internal permission' }),
    event('result', 'tool.execution_complete', { result: { content: 'private tool result' } }),
    event('shell', 'tool.execution_start', { toolName: 'bash', toolCallId: 'call-shell', arguments: { command: 'private command' } }),
    end('first'),
    event('next-round', 'assistant.turn_start', { interactionId: 'first', turnId: '1' }),
    event('answer', 'assistant.message', { content: 'The example is ready.', turnId: '1', toolRequests: [] }),
    event('next-round-end', 'assistant.turn_end', { turnId: '1' }),
    event('shutdown', 'session.shutdown'),
  ].join(''))

  expect(await readThreadRecord(path, parseCopilotThread)).toEqual({
    thread: { items: [
      { kind: 'user', id: 'user', text: 'Change the example.', at: TIME },
      { kind: 'assistant', id: 'progress', text: 'I’ll check the file.', at: TIME },
      { kind: 'tools', id: 'progress:tool0', calls: [
        { name: 'edit', summary: 'example.txt' }, { name: 'check', summary: '' }, { name: 'bash', summary: '' },
      ] },
      { kind: 'assistant', id: 'answer', text: 'The example is ready.', at: TIME },
    ] },
    tasks: null,
    answerComplete: true,
    completedTurnId: 'first',
  })
})

it('renders a continued session and never treats an aborted or unfinished answer as complete', async () => {
  writeFileSync(path, header() + prompt('user', 'Try the example.') + begin('first') +
    event('partial', 'assistant.message', { content: 'Starting', turnId: '0' }))
  expect(await readThreadRecord(path, parseCopilotThread)).toMatchObject({ answerComplete: false })

  appendFileSync(path, end('first') + event('abort', 'abort'))
  const stopped = await readThreadRecord(path, parseCopilotThread)
  expect(stopped).toMatchObject({ answerComplete: false })
  expect(stopped).not.toHaveProperty('completedTurnId')

  appendFileSync(path, event('resume', 'session.resume') +
    event('steer', 'user.message', { content: 'Use the sample instead.', delivery: 'queued' }) +
    begin('second') + event('finished', 'assistant.message', { content: 'Sample ready.', turnId: '0' }) + end('second'))
  expect(await readThreadRecord(path, parseCopilotThread)).toMatchObject({
    answerComplete: true, completedTurnId: 'second', thread: { items: [
      { id: 'user' }, { id: 'partial' }, { id: 'steer' }, { id: 'finished' },
    ] },
  })
})

it('parses only appended lines, keeping previous item identities when the last group grows', async () => {
  const tool = (id: string, name: string) => event(id, 'tool.execution_start', { toolCallId: id, toolName: name, arguments: { path: 'sample.txt' } })
  writeFileSync(path, header() + Array.from({ length: 1_100 }, (_, i) => prompt(`user-${i}`, 'Show the sample.')).join('') + tool('view', 'view'))
  const lengths = vi.fn()
  const parse = Object.assign(parseCopilotThread.bind(null), {
    incremental: () => {
      const fold = parseCopilotThread.incremental!()
      return (...args: Parameters<typeof fold>) => {
        lengths(args[0].length)
        return fold(...args)
      }
    },
  })
  const before = (await readThreadRecord(path, parse))!
  lengths.mockClear()
  expect(await readThreadRecord(path, parse)).toBe(before)
  expect(lengths).not.toHaveBeenCalled()

  const appended = tool('edit', 'edit')
  appendFileSync(path, appended.slice(0, -8))
  expect((await readThreadRecord(path, parse))?.thread.items).toBe(before.thread.items)
  expect(lengths).not.toHaveBeenCalled()

  appendFileSync(path, appended.slice(-8))
  const after = (await readThreadRecord(path, parse))!
  expect(lengths.mock.calls).toEqual([[1]])
  expect(after.thread.items).toHaveLength(1_101)
  expect(after.thread.items[0]).toBe(before.thread.items[0])
  expect(after.thread.items[1_099]).toBe(before.thread.items[1_099])
  expect(before.thread.items.at(-1)).toMatchObject({ id: 'view', calls: [{ name: 'view' }] })
  expect(after.thread.items.at(-1)).toMatchObject({ id: 'view', calls: [{ name: 'view' }, { name: 'edit' }] })
})

it('rejects a record belonging to a different native session', async () => {
  writeFileSync(path, header().replace(SESSION, SESSION.slice(0, -1) + '2') + prompt('user', 'Wrong session'))
  expect((await readThreadRecord(path, parseCopilotThread))?.thread.items).toEqual([])
})

it('only renders records in the supported format', async () => {
  writeFileSync(path, header(2) + prompt('user', 'Unsupported format.'))
  expect((await readThreadRecord(path, parseCopilotThread))?.thread.items).toEqual([])
})

it('reads and resumes only named sessions without offering outside discovery', async () => {
  vi.stubEnv('ORBIT_COPILOT_BIN', undefined)
  const readHistory = vi.fn(async () => null)
  const source = copilotSource({ home, readHistory })
  expect(source.provider).toBe('copilot')
  expect(await source.list(5, {})).toEqual([])
  expect(source.cursorCap(5)).toBe(5)
  expect(source.folders()).toEqual([])
  expect(await source.recordPath(SESSION)).toBeNull()

  writeFileSync(path, header() + prompt('user', 'Read the sample.'))
  expect(await source.recordPath(SESSION)).toBe(path)
  expect(source.open({ nativeRef: SESSION, desktopSessionId: null })).toEqual({ url: null, resume: `copilot --resume ${SESSION}` })
  await source.readHistory(SESSION, 'turn')
  expect(readHistory).toHaveBeenCalledExactlyOnceWith(SESSION, 'turn')

  for (const ref of ['', '../session-state', SESSION + '\n', '--help', 'plain-token']) {
    expect(await source.recordPath(ref)).toBeNull()
    expect(await source.readHistory(ref)).toBeNull()
    expect(source.open({ nativeRef: ref, desktopSessionId: null })).toEqual({ url: null, resume: null })
  }
  expect(readHistory).toHaveBeenCalledTimes(1)
})

it('resumes using the configured Copilot executable when set', () => {
  vi.stubEnv('ORBIT_COPILOT_BIN', '/example tools/copilot')
  const source = copilotSource({ home, readHistory: async () => null })
  expect(source.open({ nativeRef: SESSION, desktopSessionId: null }).resume).toBe(`'/example tools/copilot' --resume ${SESSION}`)
})

it('ignores symlinked session directories and event records', async () => {
  const source = copilotSource({ home, readHistory: async () => null })
  const other = join(home, 'other')
  mkdirSync(other)
  writeFileSync(join(other, 'events.jsonl'), header())
  symlinkSync(join(other, 'events.jsonl'), path)
  expect(await source.recordPath(SESSION)).toBeNull()

  rmSync(dirname(path), { recursive: true })
  symlinkSync(other, dirname(path))
  expect(await source.recordPath(SESSION)).toBeNull()
})

it('keeps a reply provisional if its round contains an unreadable event', async () => {
  writeFileSync(path, header() + prompt('request', 'Example') + begin('step') +
    event('reply', 'assistant.message', { turnId: '0', content: 'Partial' }) + 'invalid\n' + end('step'))
  const record = await readThreadRecord(path, parseCopilotThread)
  expect(record?.answerComplete).toBe(false)
})
