import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KILL_GRACE_MS } from '../../../src/main/housekeeping/types'
import { AGY_MODELS_ARGS, CLAUDE_MODELS_ARGS, fetchAgyModels, fetchClaudeModels, fetchCodexModels, type SpawnClaude } from '../../../src/main/models/fetch'
import type { Model } from '../../../src/main/providers/codex/protocol/v2/Model'
import { retryingLookup, type ChildLike } from '../../../src/main/providers/common'
import { RunError, type Runner } from '../../../src/main/usage/fetch'
import { waitUntil } from '../../processes'

const fixture = (name: string) => readFileSync(join(__dirname, '../../fixtures/models', name), 'utf8')
const found = (path: string) => retryingLookup(async () => path)
const missing = () =>
  retryingLookup(async (): Promise<string> => {
    throw new Error('claude not found on PATH')
  })

/**
 * A `claude` stand-in: records what Orbit writes, and lets the test answer, print to stderr or exit. With `holdPipes`,
 * its exit is a CLI that left a grandchild holding its pipes: 'exit' comes, 'close' never does.
 */
class FakeClaude extends EventEmitter implements ChildLike {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly pid = 4242
  readonly written: unknown[] = []
  readonly signals: (NodeJS.Signals | undefined)[] = []
  holdPipes = false
  private ended = false

  constructor(private readonly onRequest?: (fake: FakeClaude, request: Record<string, unknown>) => void) {
    super()
    this.stdin.setEncoding('utf8').on('data', (chunk: string) => {
      for (const line of chunk.split('\n').filter(Boolean)) {
        const msg = JSON.parse(line) as Record<string, unknown>
        this.written.push(msg)
        this.onRequest?.(this, msg)
      }
    })
  }

  send(msg: unknown): void {
    this.stdout.write(`${JSON.stringify(msg)}\n`)
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.ended) return
    this.ended = true
    this.emit('exit', code, signal)
    if (this.holdPipes) return
    this.stdout.end()
    this.stderr.end()
    setImmediate(() => this.emit('close', code, signal))
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.signals.push(signal)
    this.exit(null, signal ?? 'SIGTERM')
    return true
  }
}

/** Answers initialize with the captured answer, under the id Orbit asked with. */
const answering = (fake: FakeClaude, request: Record<string, unknown>) => {
  const answer = JSON.parse(fixture('claude-initialize.json')) as { response: Record<string, unknown> }
  fake.send({ ...answer, response: { ...answer.response, request_id: request['request_id'] } })
}

function spawning(fake: FakeClaude) {
  const calls: { bin: string; args: string[]; cwd: string; cwdExisted: boolean }[] = []
  const spawn: SpawnClaude = (bin, args, opts) => {
    calls.push({ bin, args, cwd: opts.cwd, cwdExisted: existsSync(opts.cwd) })
    return fake
  }
  return { spawn, calls }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('fetchClaudeModels', () => {
  it('asks a turn-less claude in a scratch folder for initialize, reads its models, then stops it and removes the folder', async () => {
    const fake = new FakeClaude(answering)
    const { spawn, calls } = spawning(fake)
    const models = await fetchClaudeModels(undefined, spawn, found('/bin/claude'))
    expect(calls).toEqual([{ bin: '/bin/claude', args: CLAUDE_MODELS_ARGS, cwd: expect.stringContaining('orbit-housekeeping-'), cwdExisted: true }])
    // No user, project or MCP config: --strict-mcp-config with no --mcp-config starts none of the user's MCP servers.
    expect(CLAUDE_MODELS_ARGS).toEqual([
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--no-session-persistence',
      '--setting-sources',
      '',
      '--strict-mcp-config',
    ])
    expect(fake.written).toEqual([{ type: 'control_request', request_id: expect.any(String), request: { subtype: 'initialize' } }])
    expect(models).toHaveLength(13)
    expect(models.find((m) => m.id === 'claude-opus-5-5')).toMatchObject({ label: 'Opus 5.5', fast: true, current: true })
    expect(fake.signals).toEqual(['SIGTERM'])
    expect(existsSync(calls[0]!.cwd)).toBe(false)
  })

  it('ignores answers to other requests and lines that are not JSON', async () => {
    const fake = new FakeClaude((f, request) => {
      f.stdout.write('not json\n')
      f.send({ type: 'system', subtype: 'init' })
      f.send({ type: 'control_response', response: { subtype: 'success', request_id: 'someone-else', response: { models: [] } } })
      answering(f, request)
    })
    const models = await fetchClaudeModels(undefined, spawning(fake).spawn, found('/bin/claude'))
    expect(models).toHaveLength(13)
  })

  it('ignores JSON lines that are no message, and a control_response with no response object, never throwing', async () => {
    const fake = new FakeClaude((f, request) => {
      f.stdout.write('null\n')
      f.stdout.write('42\n')
      f.send({ type: 'control_response' })
      f.send({ type: 'control_response', response: 'not an object' })
      f.send({ type: 'control_response', response: null })
      answering(f, request)
    })
    await expect(fetchClaudeModels(undefined, spawning(fake).spawn, found('/bin/claude'))).resolves.toHaveLength(13)
  })

  it("rejects with the CLI's stderr when it exits before it answers, and looks the binary up again next time", async () => {
    const fake = new FakeClaude((f) => {
      f.stderr.write('Invalid API key · Please run /login\n')
      setImmediate(() => f.exit(1))
    })
    const lookup = vi.fn(async () => '/bin/claude')
    const bin = retryingLookup(lookup)
    const { spawn, calls } = spawning(fake)
    await expect(fetchClaudeModels(undefined, spawn, bin)).rejects.toThrow(/Invalid API key/)
    expect(existsSync(calls[0]!.cwd)).toBe(false)
    const again = new FakeClaude(answering)
    await fetchClaudeModels(undefined, spawning(again).spawn, bin)
    expect(lookup).toHaveBeenCalledTimes(2)
    // A call that answered keeps the binary it found: the next looks nothing up.
    await fetchClaudeModels(undefined, spawning(new FakeClaude(answering)).spawn, bin)
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it('rejects with the error Claude Code answers initialize with', async () => {
    const fake = new FakeClaude((f, request) => f.send({ type: 'control_response', response: { subtype: 'error', request_id: request['request_id'], error: 'not signed in' } }))
    await expect(fetchClaudeModels(undefined, spawning(fake).spawn, found('/bin/claude'))).rejects.toThrow(/not signed in/)
    expect(fake.signals).toEqual(['SIGTERM'])
  })

  it('says Claude Code is not installed when the binary cannot be found, starting nothing', async () => {
    const fake = new FakeClaude(answering)
    const { spawn, calls } = spawning(fake)
    await expect(fetchClaudeModels(undefined, spawn, missing())).rejects.toThrow('Claude Code is not installed or not on PATH.')
    expect(calls).toEqual([])
  })

  it('stops the child when the signal aborts, and rejects saying so', async () => {
    const fake = new FakeClaude()
    const { spawn, calls } = spawning(fake)
    const controller = new AbortController()
    const reading = fetchClaudeModels(controller.signal, spawn, found('/bin/claude'))
    await vi.waitFor(() => expect(fake.written).toHaveLength(1))
    controller.abort()
    await expect(reading).rejects.toThrow('Claude Code was stopped before it answered.')
    expect(fake.signals).toEqual(['SIGTERM'])
    expect(existsSync(calls[0]!.cwd)).toBe(false)
  })
})

describe('fetchClaudeModels waits on the process, not a clock', () => {
  it('sets no clock on the read: it waits on the CLI however long it takes to answer', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    let request: Record<string, unknown> | undefined
    const fake = new FakeClaude((_f, r) => (request = r))
    const reading = fetchClaudeModels(undefined, spawning(fake).spawn, found('/bin/claude'))
    await waitUntil(() => expect(request).toBeDefined())
    expect(timeout).not.toHaveBeenCalled()
    answering(fake, request!)
    await expect(reading).resolves.toHaveLength(13)
    expect(timeout).not.toHaveBeenCalled()
  })

  it('fails at once with its stderr when the CLI exits before it answers, though a grandchild holds its pipes, and signals no exited pid', async () => {
    const fake = new FakeClaude((f) => {
      f.stderr.write('Invalid API key · Please run /login\n')
      setImmediate(() => f.exit(1))
    })
    fake.holdPipes = true
    const { spawn, calls } = spawning(fake)
    await expect(fetchClaudeModels(undefined, spawn, found('/bin/claude'))).rejects.toThrow(/exited \(code 1\)[\s\S]*Invalid API key/)
    expect(fake.signals).toEqual([])
    expect(existsSync(calls[0]!.cwd)).toBe(false)
  })

  it('settles once the stopped CLI exited, though a grandchild holds its pipes, and never SIGKILLs it after', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const fake = new FakeClaude(answering)
    fake.holdPipes = true
    await expect(fetchClaudeModels(undefined, spawning(fake).spawn, found('/bin/claude'))).resolves.toHaveLength(13)
    expect(fake.signals).toEqual(['SIGTERM'])
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS * 2)
    expect(fake.signals).toEqual(['SIGTERM'])
  })
})

describe('fetchAgyModels', () => {
  function runner(answer: () => string | Error) {
    const calls: { bin: string; args: string[]; cwd: string; timeoutMs?: number; cwdExisted: boolean; signal?: AbortSignal }[] = []
    const run: Runner = async (bin, args, opts) => {
      calls.push({ bin, args, cwd: opts.cwd, timeoutMs: opts.timeoutMs, cwdExisted: existsSync(opts.cwd), signal: opts.signal })
      const out = answer()
      if (out instanceof Error) throw out
      return out
    }
    return { run, calls }
  }

  it('runs `agy models` in a scratch folder and reads its lines', async () => {
    const { run, calls } = runner(() => fixture('agy-models.txt'))
    const { signal } = new AbortController()
    const models = await fetchAgyModels(signal, run, found('/bin/agy'))
    // No clock (runCli with no timeoutMs): the read waits on the process until it exits or the service stops it, through
    // the signal it hands the run.
    expect(calls).toEqual([{ bin: '/bin/agy', args: AGY_MODELS_ARGS, cwd: expect.stringContaining('orbit-housekeeping-'), timeoutMs: undefined, cwdExisted: true, signal }])
    expect(calls[0]!.signal).toBe(signal)
    expect(AGY_MODELS_ARGS).toEqual(['models'])
    expect(models.map((m) => m.id)).toEqual(['gemini-4-hydrogen'])
    expect(existsSync(calls[0]!.cwd)).toBe(false)
  })

  it("rejects with stderr's first line when agy fails, and says so when it is missing or was stopped", async () => {
    await expect(fetchAgyModels(undefined, runner(() => new RunError('agy exited with 1', 'EXIT', '', '\nnot signed in\nmore')).run, found('/bin/agy'))).rejects.toThrow(
      'The Antigravity CLI (agy) could not list its models: not signed in',
    )
    await expect(fetchAgyModels(undefined, runner(() => new RunError('x', 'ENOENT')).run, found('/bin/agy'))).rejects.toThrow('The Antigravity CLI (agy) is not installed or not on PATH.')
    await expect(fetchAgyModels(undefined, runner(() => new RunError('x', 'ABORTED')).run, found('/bin/agy'))).rejects.toThrow('The Antigravity CLI (agy) was stopped before it answered.')
    await expect(fetchAgyModels(undefined, runner(() => '').run, missing())).rejects.toThrow('The Antigravity CLI (agy) is not installed or not on PATH.')
  })
})

describe('fetchCodexModels', () => {
  it("reads Orbit's app-server model list", async () => {
    const data = (JSON.parse(fixture('codex-model-list.json')) as { data: Model[] }).data
    const listModels = vi.fn(async (_signal?: AbortSignal) => data)
    const { signal } = new AbortController()
    const models = await fetchCodexModels({ listModels }, signal)
    expect(listModels).toHaveBeenCalledWith(signal)
    expect(listModels.mock.calls[0]![0]).toBe(signal)
    expect(models.filter((m) => m.current).map((m) => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-luna'])
  })

  it('says Codex was stopped when the signal ended the call, else passes the reason on', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(fetchCodexModels({ listModels: async () => Promise.reject(new Error('aborted')) }, controller.signal)).rejects.toThrow('Codex was stopped before it answered.')
    await expect(fetchCodexModels({ listModels: async () => Promise.reject(new Error('codex is not signed in.')) })).rejects.toThrow('codex is not signed in.')
  })
})
