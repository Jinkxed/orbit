// @vitest-environment node
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reconcileRun } from '../../../src/main/recovery'
import { readCopilotHistory } from '../../../src/main/providers/copilot/history'
import { CAPABILITY_NOTICE } from '../../../src/shared/orbitContext'

const REF = '00000001-0000-4000-8000-0000000000d1'
const OTHER = '00000001-0000-4000-8000-0000000000d2'
const ms = (offset: number) => Date.UTC(2026, 0, 1) + offset
const at = (offset: number) => new Date(ms(offset)).toISOString()

function event(type: string, offset: number, data: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, id: `event-${offset}`, timestamp: at(offset), data, ...extra }) + '\n'
}

function prompt(interactionId: string, offset: number, content: string, data: Record<string, unknown> = {}): string {
  return event('user.message', offset, { interactionId, content, messageId: `message-${interactionId}`,
    turnId: '0', hasSubmittedTask: true, delivery: 'idle', ...data })
}

function round(interactionId: string, offset: number, content: string, toolRequests: unknown[] = [], turnId = '0'): string {
  return event('assistant.turn_start', offset, { turnId, interactionId }) +
    event('assistant.message', offset + 1, { turnId, interactionId, content, toolRequests }) +
    event('assistant.turn_end', offset + 2, { turnId })
}

describe('readCopilotHistory', () => {
  let root: string
  let profile: string
  let path: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'orbit-copilot-history-'))
    profile = join(root, 'profile')
    path = join(profile, 'session-state', REF, 'events.jsonl')
    await mkdir(dirname(path), { recursive: true })
    vi.stubEnv('COPILOT_HOME', profile)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })

  const header = (data: Record<string, unknown> = {}) => event('session.start', 1, { sessionId: REF, version: 1, startTime: at(0), ...data })
  const write = (log: string) => writeFile(path, header() + log)

  async function observeReads() {
    const file = await open(path, 'r')
    const proto = Object.getPrototypeOf(file) as { read: (...args: unknown[]) => Promise<{ bytesRead: number }> }
    await file.close()
    const original = proto.read
    return { reads: vi.spyOn(proto, 'read'), original }
  }

  it('recovers one turn across tool rounds and keeps ACP and terminal turns distinct', async () => {
    const reply = '  Recovered with formatting.\n'
    const lastRound = round('first', 15, reply, [], '1')
    await write(event('session.model_change', 2, { newModel: 'demo-model' }) +
      prompt('first', 10, `Try the fixture.\n\n${CAPABILITY_NOTICE}`, { clientTurnId: 'acp-demo-1', transformedContent: 'Internal prompt' }) +
      round('first', 11, 'Working on it.', [{ name: 'example' }]) +
      event('tool.execution_complete', 14, { result: 'Internal tool result' }) + lastRound + lastRound +
      event('session.shutdown', 18) + event('session.resume', 19, { selectedModel: 'demo-model-2' }) +
      prompt('terminal', 20, 'Continue in the CLI.') + round('terminal', 21, 'Continued.') +
      event('session.shutdown', 25))

    expect(await readCopilotHistory(REF)).toEqual({
      turns: [
        { turnId: 'first', requestId: 'acp-demo-1', userText: 'Try the fixture.', status: 'completed',
          assistantFinal: reply, startedAt: at(10), endedAt: at(17), lastAt: at(17) },
        { turnId: 'terminal', userText: 'Continue in the CLI.', status: 'completed', assistantFinal: 'Continued.',
          startedAt: at(20), endedAt: at(23), lastAt: at(23) },
      ],
      startedAt: at(0), lastActivityAt: at(25), precision: 'ms', model: 'demo-model-2',
    })
  })

  it('reconciles a saved attachment and a steer even when a tool result fills the usual page', async () => {
    await write(prompt('original', 10, 'Attached file "Example.pdf": /tmp/attachments/' + REF + '.pdf\n\nRead this') +
      event('user.message', 20, { content: 'Summarize', interactionId: 'steer' }, { __copilotOriginatingMessageId: 'message-original' }) +
      event('tool.execution_complete', 21, { output: 'x'.repeat(3 * 1024 * 1024) }) +
      round('steer', 22, 'Summary'))
    const history = await readCopilotHistory(REF)
    expect(history?.turns[0]?.userText).toBe('Read this')
    expect(reconcileRun({ lastUserText: 'Summarize', lastUserAt: at(19), hasLaterEvent: false, isFirst: false }, history))
      .toMatchObject({ kind: 'recovered', assistantFinal: 'Summary' })
    expect(reconcileRun({ lastUserText: 'Summarize', lastUserAt: at(21), hasLaterEvent: false, isFirst: false }, history))
      .toEqual({ kind: 'interrupted' })
  })

  it('keeps a steer under its opening prompt and lets a recorded abort override a finished round', async () => {
    await write(prompt('original', 10, 'Original prompt', { clientTurnId: 'acp-demo-1' }) +
      round('original', 11, 'Earlier reply') +
      event('user.message', 20, { content: 'Steered prompt', delivery: 'queued', interactionId: 'steer',
        messageId: 'message-steer', clientTurnId: 'acp-demo-1' }, { __copilotOriginatingMessageId: 'message-original' }) +
      round('steer', 21, 'Last reply') +
      prompt('cancelled', 30, 'Cancel me') + round('cancelled', 31, 'Partial answer') +
      event('abort', 34, { reason: 'user_abort' }) +
      prompt('failed', 40, 'Fail me') + event('session.error', 41, { errorType: 'fixture' }))

    const history = await readCopilotHistory(REF, undefined, 'original')
    expect(history?.turns).toMatchObject([
      { turnId: 'original', userText: 'Original prompt', steeredText: 'Steered prompt',
        assistantFinal: 'Last reply', status: 'completed', startedAt: at(10), endedAt: at(23) },
      { turnId: 'cancelled', status: 'interrupted', assistantFinal: null, endedAt: at(34) },
      { turnId: 'failed', status: 'failed', assistantFinal: null, endedAt: at(41) },
    ])
  })

  it('ignores uncommitted lines and never recovers progress, malformed rounds, or answers from another interaction', async () => {
    await write(prompt('progress', 10, 'Check progress') + round('progress', 11, 'Using a tool', [{ name: 'example' }]) +
      event('session.resume', 14) + prompt('damaged', 20, 'Check damage') +
      event('assistant.turn_start', 21, { turnId: '0', interactionId: 'damaged' }) +
      event('assistant.message', 22, { turnId: '0', interactionId: 'damaged', content: 'Possibly incomplete' }) +
      '{malformed}\n' + event('assistant.turn_end', 23, { turnId: '0' }) +
      prompt('open', 30, 'Check open') +
      event('assistant.turn_start', 31, { turnId: '0', interactionId: 'open' }) +
      event('assistant.message', 32, { turnId: '0', interactionId: 'elsewhere', content: 'Unrelated answer' }) +
      event('assistant.message', 33, { turnId: '0', interactionId: 'open', content: 'Waiting for an end' }) +
      event('assistant.turn_end', 34, { turnId: '0' }).trimEnd())

    const history = await readCopilotHistory(REF)
    expect(history?.lastActivityAt).toBe(at(33))
    expect(history?.turns).toMatchObject([
      { status: 'interrupted', assistantFinal: null, endedAt: null, lastAt: at(13) },
      { status: 'interrupted', assistantFinal: null, endedAt: null, lastAt: at(23) },
      { status: 'in_progress', assistantFinal: null, endedAt: null, lastAt: at(33) },
    ])
  })

  it('reads only the header and recent page for an ID or time mark, including the boundary turn', async () => {
    await write(prompt('old', 10, 'Old') + round('old', 11, 'Old reply') +
      event('system.message', 15, { content: 'x'.repeat(800 * 1024) }) +
      prompt('marked', 20, 'Boundary') + round('marked', 21, 'Boundary reply') +
      prompt('new', 30, 'New') + round('new', 31, 'New reply'))
    const { reads } = await observeReads()

    for (const through of ['marked', ms(23)]) {
      reads.mockClear()
      const history = await readCopilotHistory(REF, undefined, through)
      expect(history?.turns.map(turn => turn.turnId)).toEqual(['marked', 'new'])
      expect(reads.mock.calls.map(args => args[3])).toEqual([0, expect.any(Number)])
      expect(reads.mock.calls[1]![3]).toBeGreaterThan(500 * 1024)
    }
    expect((await readCopilotHistory(REF, undefined, 'unknown'))?.turns.map(turn => turn.turnId)).toEqual(['old', 'marked', 'new'])
  })

  it('caps an unmarked read and discards cut lines while preserving a full line across pages', async () => {
    const answer = 'é🌱'.repeat(60 * 1024)
    await write(prompt('old', 10, 'Outside the window') + round('old', 11, 'Outside reply') +
      event('system.message', 15, { content: 'x'.repeat(3 * 1024 * 1024) }) +
      prompt('recent', 20, 'Inside the window') + round('recent', 21, answer))
    const { reads } = await observeReads()

    const history = await readCopilotHistory(REF)
    expect(history?.turns).toMatchObject([{ turnId: 'recent', status: 'completed' }])
    expect(history?.turns[0]?.assistantFinal).toBe(answer)
    expect(reads.mock.calls.reduce((total, args) => total + Number(args[2]), 0)).toBe(2 * 1024 * 1024 + 64 * 1024)
  })

  it('propagates cancellation and makes no further file reads after abort', async () => {
    await write(event('system.message', 2, { content: 'x'.repeat(800 * 1024) }))
    const { reads, original } = await observeReads()
    const controller = new AbortController()
    const cancelled = new Error('cancelled history')
    reads.mockImplementationOnce(async function (this: unknown, ...args: unknown[]) {
      const result = await original.apply(this, args)
      controller.abort(cancelled)
      return result
    })

    await expect(readCopilotHistory(REF, controller.signal)).rejects.toBe(cancelled)
    await expect(readCopilotHistory(REF, controller.signal)).rejects.toBe(cancelled)
    expect(reads).toHaveBeenCalledTimes(1)
  })

  it('selects the requested session in the default profile and never follows other session paths', async () => {
    vi.stubEnv('COPILOT_HOME', undefined)
    vi.stubEnv('HOME', root)
    const dir = join(root, '.copilot', 'session-state')
    const selected = join(dir, REF)
    await mkdir(selected, { recursive: true })
    await writeFile(join(selected, 'events.jsonl'), header() + prompt('first', 10, 'Selected'))

    for (const invalid of [OTHER, '', '..', `../${REF}`, `${REF}/events.jsonl`, `${REF}\n`]) {
      await expect(readCopilotHistory(invalid)).resolves.toBeNull()
    }
    expect((await readCopilotHistory(REF))?.turns[0]?.userText).toBe('Selected')
    await symlink(selected, join(dir, OTHER), 'dir')
    await expect(readCopilotHistory(OTHER)).rejects.toThrow(/symlink/)

    await mkdir(join(dir, '00000001-0000-4000-8000-0000000000d3'))
    await symlink(join(selected, 'events.jsonl'), join(dir, '00000001-0000-4000-8000-0000000000d3', 'events.jsonl'))
    await expect(readCopilotHistory('00000001-0000-4000-8000-0000000000d3')).rejects.toMatchObject({ code: 'ELOOP' })
  })

  it('rejects unreadable record types, unknown versions, and a header from a different session', async () => {
    await mkdir(path)
    await expect(readCopilotHistory(REF)).rejects.toThrow(/regular file/)
    await rm(path, { recursive: true })
    for (const bad of [{ version: 2 }, { sessionId: OTHER }]) {
      await writeFile(path, header(bad) + prompt('wrong', 10, 'Wrong record'))
      await expect(readCopilotHistory(REF)).rejects.toThrow(/history header/)
    }
  })
})
