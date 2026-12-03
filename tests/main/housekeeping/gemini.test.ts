// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  GeminiHousekeeper,
  HOUSEKEEPING_AGENT,
  type GeminiHousekeeperDeps,
  PendingConversations,
  forgetConversation,
  geminiPrompt,
  sweepConversations,
} from '../../../src/main/housekeeping/gemini'
import { TASKS } from '../../../src/main/housekeeping/prompts'
import { HOUSEKEEPING_MODELS, HOUSEKEEPING_TIMEOUT_MS, KILL_GRACE_MS } from '../../../src/main/housekeeping/types'
import { agentPath } from '../../../src/main/providers/gemini/agentDef'
import { ACP_SESSION, FakeAgyAcp } from './fakes'

const CONVERSATION = ACP_SESSION

const temps: string[] = []
const tempDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}
/** A pending-conversations folder of the test's own, never ORBIT_HOME's. */
const pendingStore = (alive?: (pid: number) => boolean) => new PendingConversations(join(tempDir('orbit-gemini-pending-'), 'pending'), alive)

interface Spawned {
  bin: string
  args: string[]
  cwd: string
  /** The scratch folder's files when agy started: the housekeeping agent alone. */
  files: string[]
  agent: string
  child: FakeAgyAcp
}

function setup(child: () => FakeAgyAcp, deps: Partial<GeminiHousekeeperDeps> = {}) {
  const spawned: Spawned[] = []
  const forgotten: string[] = []
  const pending = deps.pending ?? pendingStore()
  const hk = new GeminiHousekeeper({
    bin: async () => '/fake/agy',
    spawn: (bin, args, opts) => {
      const c = child()
      const agentFile = agentPath(opts.cwd, HOUSEKEEPING_AGENT)
      spawned.push({ bin, args, cwd: opts.cwd, files: readdirSync(opts.cwd, { recursive: true }) as string[], agent: readFileSync(agentFile, 'utf8'), child: c })
      return c
    },
    forget: async (_bin, id) => void forgotten.push(id),
    agentCheckMs: 200,
    ...deps,
    pending,
  })
  return { hk, spawned, forgotten, pending }
}

const reply = (value: unknown) => () => new FakeAgyAcp({ reply: JSON.stringify(value) })

afterEach(() => {
  vi.useRealTimers()
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('GeminiHousekeeper', () => {
  it('runs agy acp with telemetry off, as the housekeeping agent, its log in the scratch folder', async () => {
    const { hk, spawned } = setup(reply({ title: 'Check RFP answers' }))
    const res = await hk.run<{ title: string }>('title', 'Check the RFP answers against the workbook')
    const { args, bin, cwd } = spawned[0]!
    expect(bin).toBe('/fake/agy')
    expect(args).toEqual(['acp', '--disable-telemetry', '--agent', HOUSEKEEPING_AGENT, '--log-file', join(cwd, 'agy.log')])
    expect(res).toMatchObject({ value: { title: 'Check RFP answers' }, model: HOUSEKEEPING_MODELS.gemini, backend: 'gemini' })
  })

  it('opens one session in the scratch folder with no MCP servers, on Hydrogen at low thinking, and sends the prompt with its schema', async () => {
    const { hk, spawned } = setup(reply({ waiting: true }))
    await hk.run('waiting', 'Which way should it go?')
    const { child, cwd } = spawned[0]!
    expect(child.sent('initialize')[0]!['params']).toMatchObject({ clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } })
    expect(child.sent('session/new').map((m) => m['params'])).toEqual([{ cwd, mcpServers: [] }])
    // Hydrogen is already the session's model: only the thinking level is set.
    expect(child.sent('session/set_config_option').map((m) => m['params'])).toEqual([
      { sessionId: CONVERSATION, configId: 'thought_level', value: 'low' },
    ])
    const prompts = child.sent('session/prompt').map((m) => m['params'])
    expect(prompts).toEqual([{ sessionId: CONVERSATION, prompt: [{ type: 'text', text: geminiPrompt('waiting', 'Which way should it go?') }] }])
    expect(geminiPrompt('waiting', 'x')).toContain(TASKS.waiting.prompt('x'))
    expect(geminiPrompt('waiting', 'x')).toContain(JSON.stringify(TASKS.waiting.schema))
  })

  it('runs each call in its own fresh temp folder holding only the agent definition, removed afterwards', async () => {
    const { hk, spawned } = setup(reply({ title: 'T' }))
    await hk.run('title', 'a')
    await hk.run('title', 'b')
    const [a, b] = spawned
    expect(a!.cwd.startsWith(tmpdir())).toBe(true)
    expect(a!.cwd).not.toBe(b!.cwd)
    expect(a!.files.filter((f) => f.endsWith('.md'))).toEqual([relative(a!.cwd, agentPath(a!.cwd, HOUSEKEEPING_AGENT))])
    expect(existsSync(a!.cwd) || existsSync(b!.cwd)).toBe(false)
  })

  it('the agent definition offers no tools and inherits nothing', async () => {
    const { hk, spawned } = setup(reply({ title: 'T' }))
    await hk.run('title', 'a')
    const md = spawned[0]!.agent
    expect(md).toMatch(new RegExp(`^name: ${HOUSEKEEPING_AGENT}$`, 'm'))
    expect(md).toMatch(/^tools: \[\]$/m)
    expect(md).toMatch(/^excludeDefaultComponents: true$/m)
    expect(md).toMatch(/^inheritMcp: false$/m)
    expect(md).toMatch(/^inheritCustomizations: false$/m)
    expect(md).toMatch(/^subagent: false$/m)
  })

  it('parses each task shape from the reply text, a code fence around it allowed', async () => {
    const decision = setup(reply({ status: 'decided', text: 'Ship Friday.' }))
    expect((await decision.hk.run('decision', 'x')).value).toEqual({ status: 'decided', text: 'Ship Friday.' })
    const fenced = setup(() => new FakeAgyAcp({ reply: '```json\n{"line":"Fixed the build."}\n```' }))
    expect((await fenced.hk.run('update', 'x')).value).toEqual({ line: 'Fixed the build.' })
  })

  it('malformed model output rejects like the other housekeepers', async () => {
    const prose = setup(() => new FakeAgyAcp({ reply: 'Here is your title: RFP check' }))
    await expect(prose.hk.run('title', 'x')).rejects.toThrow(/housekeeping title: malformed model output \(not JSON\)/)
    const wrongShape = setup(reply({ status: 'maybe', text: null }))
    await expect(wrongShape.hk.run('decision', 'x')).rejects.toThrow(/housekeeping decision: malformed model output/)
  })

  it('a refused prompt rejects with its message; a sign-in refusal says what to do', async () => {
    const refused = setup(() => new FakeAgyAcp({ promptError: { code: -32603, message: 'quota exhausted' } }))
    await expect(refused.hk.run('title', 'x')).rejects.toThrow(/housekeeping title: agy refused session\/prompt: quota exhausted/)
    const signedOut = setup(() => new FakeAgyAcp({ promptError: { code: -32000, message: 'Authentication required' } }))
    await expect(signedOut.hk.run('title', 'x')).rejects.toThrow(/Sign in to the Antigravity CLI/)
  })

  it('a turn that ends other than end_turn rejects', async () => {
    const { hk } = setup(() => new FakeAgyAcp({ reply: '{"title":"T"}', stopReason: 'max_tokens' }))
    await expect(hk.run('title', 'x')).rejects.toThrow(/housekeeping title: agy ended the turn: max_tokens/)
  })

  it('an exit before the answer rejects with the exit code and stderr', async () => {
    const { hk } = setup(() => new FakeAgyAcp({ exitAfterSession: 2, stderr: 'panic: out of quota\n' }))
    await expect(hk.run('title', 'x')).rejects.toThrow(/agy exited \(code 2\) before answering[\s\S]*panic: out of quota/)
  })

  it('an exit during a request (initialize) rejects with the exit code and stderr, not only the closed output', async () => {
    const { hk } = setup(() => new FakeAgyAcp({ exitOnInitialize: 2, stderr: 'fatal: config unreadable\n' }))
    await expect(hk.run('title', 'x')).rejects.toThrow(/agy exited \(code 2\) before answering[\s\S]*fatal: config unreadable/)
  })

  it('a tool call fails the call at once and stops the child, whatever it answered', async () => {
    const { hk, spawned } = setup(() => new FakeAgyAcp({ reply: '{"title":"T"}', toolCall: 'read_file' }))
    await expect(hk.run('title', 'x')).rejects.toThrow(/housekeeping title: agy called read_file; housekeeping runs without tools/)
    expect(spawned[0]!.child.signals[0]).toBe('SIGTERM')
  })

  it('a permission request is denied and fails the call', async () => {
    const { hk, spawned } = setup(() => new FakeAgyAcp({ reply: '{"title":"T"}', permission: true }))
    await expect(hk.run('title', 'x')).rejects.toThrow(/agy asked to use a tool; housekeeping runs without tools/)
    expect(spawned[0]!.child.responsesTo('p1').map((r) => r['result'])).toEqual([{ outcome: { outcome: 'selected', optionId: 'deny' } }])
  })

  it("sets the model when it is not already the session's", async () => {
    const { hk, spawned } = setup(() => new FakeAgyAcp({ reply: '{"title":"T"}', currentModel: 'gemini-4-other' }))
    await hk.run('title', 'x')
    expect(spawned[0]!.child.sent('session/set_config_option').map((m) => (m['params'] as Record<string, unknown>)['configId'])).toEqual([
      'model',
      'thought_level',
    ])
  })

  it('a session offering any command beyond the housekeeping agent\'s is stopped before the prompt, a new one too', async () => {
    // The default agent's commands, and ones no agy offers today (a later agy's): any of them fails closed.
    for (const command of ['browser', 'compact', 'deploy', 'run-shell']) {
      const { hk, spawned } = setup(() => new FakeAgyAcp({ reply: '{"title":"T"}', commands: ['plan', command] }))
      await expect(hk.run('title', 'x')).rejects.toThrow(new RegExp(`not running the ${HOUSEKEEPING_AGENT} agent \\(its session offers /${command}\\)`))
      expect(spawned[0]!.child.sent('session/prompt')).toHaveLength(0)
    }
  })

  it('a later command update that offers more stops the call before the prompt', async () => {
    const { hk, spawned } = setup(() => new FakeAgyAcp({ reply: '{"title":"T"}', laterCommands: ['plan', 'browser'] }))
    await expect(hk.run('title', 'x')).rejects.toThrow(/not running the orbit-housekeeping agent \(its session offers \/browser\)/)
    expect(spawned[0]!.child.sent('session/prompt')).toHaveLength(0)
  })

  it("a session offering a subset of the housekeeping agent's commands runs", async () => {
    for (const commands of [['learn'], []]) {
      const { hk } = setup(() => new FakeAgyAcp({ reply: '{"title":"T"}', commands }))
      expect((await hk.run('title', 'x')).value).toEqual({ title: 'T' })
    }
  })

  it('a session that never reports its commands is unconfirmed: stopped before the prompt', async () => {
    const { hk, spawned } = setup(() => new FakeAgyAcp({ reply: '{"title":"T"}', commands: null }))
    await expect(hk.run('title', 'x')).rejects.toThrow(/did not report the session's commands, so its agent is unconfirmed/)
    expect(spawned[0]!.child.sent('session/prompt')).toHaveLength(0)
  })

  it('records the conversation as pending when its session opens, and removes it once the child has exited', async () => {
    let seenPending: string[] = []
    const pending = pendingStore(() => false)
    const { hk, forgotten, spawned } = setup(reply({ title: 'T' }), {
      pending,
      forget: async (_bin, id) => {
        // By the time it is removed, the child is gone.
        expect(spawned[0]!.child.killed).toBe(true)
        seenPending = pending.orphans()
        forgotten.push(id)
      },
    })
    await hk.run('title', 'x')
    await hk.dispose()
    expect(seenPending).toEqual([CONVERSATION])
    expect(forgotten).toEqual([CONVERSATION])
    expect(pending.orphans()).toEqual([])
  })

  it('removes the conversation of a failed call too', async () => {
    const { hk, forgotten } = setup(() => new FakeAgyAcp({ reply: 'not json' }))
    await expect(hk.run('title', 'x')).rejects.toThrow()
    await hk.dispose()
    expect(forgotten).toEqual([CONVERSATION])
  })

  it('a call disposed mid-turn removes its conversation once its child exits; dispose waits for it', async () => {
    const pending = pendingStore(() => false)
    const { hk, spawned, forgotten } = setup(() => new FakeAgyAcp({ hang: true }), { pending })
    const settled = expect(hk.run('title', 'x')).rejects.toThrow()
    await vi.waitFor(() => expect(spawned[0]?.child.sent('session/prompt')).toHaveLength(1))
    expect(pending.orphans()).toEqual([CONVERSATION])
    await hk.dispose()
    await settled
    expect(spawned[0]!.child.killed).toBe(true)
    expect(forgotten).toEqual([CONVERSATION])
    expect(pending.orphans()).toEqual([])
  })

  it('a timed-out call whose child outlives SIGTERM is removed only after SIGKILL ends it', async () => {
    vi.useFakeTimers()
    const { hk, spawned, forgotten } = setup(() => new FakeAgyAcp({ hang: true, ignoreSigterm: true }))
    const settled = expect(hk.run('title', 'x')).rejects.toThrow(/housekeeping title: timed out after 60s/)
    await vi.advanceTimersByTimeAsync(HOUSEKEEPING_TIMEOUT_MS)
    await settled
    expect(spawned[0]!.child.signals).toEqual(['SIGTERM'])
    expect(forgotten).toEqual([])
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS)
    expect(spawned[0]!.child.signals).toEqual(['SIGTERM', 'SIGKILL'])
    await vi.advanceTimersByTimeAsync(10)
    expect(forgotten).toEqual([CONVERSATION])
  })

  it('the call settles without waiting for the removal (its model-call slot is free meanwhile); dispose waits for it', async () => {
    let removed!: () => void
    const forget = vi.fn(() => new Promise<void>((r) => (removed = r)))
    const { hk } = setup(reply({ title: 'T' }), { forget })
    expect((await hk.run('title', 'x')).value).toEqual({ title: 'T' })
    await vi.waitFor(() => expect(forget).toHaveBeenCalledWith('/fake/agy', CONVERSATION))
    let disposed = false
    const disposing = hk.dispose().then(() => (disposed = true))
    await new Promise((r) => setTimeout(r, 20))
    expect(disposed).toBe(false)
    removed()
    await disposing
    expect(disposed).toBe(true)
  })

  it('a failed removal only warns, and leaves the conversation pending for a later sweep', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pending = pendingStore(() => false)
    const { hk } = setup(reply({ title: 'T' }), { pending, forget: async () => Promise.reject(new Error('busy')) })
    expect((await hk.run('title', 'x')).value).toEqual({ title: 'T' })
    await hk.dispose()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`could not remove agy conversation ${CONVERSATION}: busy`))
    expect(pending.orphans()).toEqual([CONVERSATION])
    warn.mockRestore()
  })

  it('rejects a connector task without spawning: Gemini housekeeping has no connectors', async () => {
    const { hk, spawned } = setup(reply({ text: null, evidence: [] }))
    await expect(hk.run('lookup', 'q')).rejects.toThrow(/the Gemini backend has no connectors/)
    await expect(hk.run('tickets', 'q')).rejects.toThrow(/the Gemini backend has no connectors/)
    expect(spawned).toHaveLength(0)
  })

  it('looks the binary up once, again after a failed lookup, and again after a failed call', async () => {
    let lookups = 0
    const bin = vi.fn(async () => {
      lookups++
      if (lookups === 1) throw new Error('Antigravity CLI not installed')
      return '/fake/agy'
    })
    let next = (): FakeAgyAcp => new FakeAgyAcp({ reply: '{"title":"T"}' })
    const { hk } = setup(() => next(), { bin })
    await expect(hk.run('title', 'x')).rejects.toThrow(/not installed/)
    await hk.run('title', 'x')
    await hk.run('title', 'x')
    expect(bin).toHaveBeenCalledTimes(2)
    next = () => new FakeAgyAcp({ reply: 'not json' })
    await expect(hk.run('title', 'x')).rejects.toThrow(/malformed/)
    next = () => new FakeAgyAcp({ reply: '{"title":"T"}' })
    await hk.run('title', 'x')
    expect(bin).toHaveBeenCalledTimes(3)
  })

  it('timeout after 60s rejects and kills the child; one ignoring SIGTERM gets SIGKILL 2s later', async () => {
    vi.useFakeTimers()
    const { hk, spawned } = setup(() => new FakeAgyAcp({ hang: true, ignoreSigterm: true }))
    const settled = expect(hk.run('title', 'x')).rejects.toThrow(/housekeeping title: timed out after 60s/)
    await vi.advanceTimersByTimeAsync(HOUSEKEEPING_TIMEOUT_MS - 1)
    expect(spawned[0]!.child.signals).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    await settled
    expect(spawned[0]!.child.signals).toEqual(['SIGTERM'])
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS)
    expect(spawned[0]!.child.signals).toEqual(['SIGTERM', 'SIGKILL'])
  })

  it('dispose stops a call in flight, removes its temp folder, and refuses later calls', async () => {
    const { hk, spawned } = setup(() => new FakeAgyAcp({ hang: true }))
    const settled = expect(hk.run('title', 'x')).rejects.toThrow()
    await vi.waitFor(() => expect(spawned).toHaveLength(1))
    expect(existsSync(spawned[0]!.cwd)).toBe(true)
    const disposing = hk.dispose()
    expect(spawned[0]!.child.signals[0]).toBe('SIGTERM')
    expect(existsSync(spawned[0]!.cwd)).toBe(false)
    await settled
    await disposing
    await expect(hk.run('title', 'y')).rejects.toThrow(/disposed/)
    expect(spawned).toHaveLength(1)
  })
})

describe('PendingConversations and sweepConversations', () => {
  it('adds and removes ids under this process, and reads a missing folder as empty', () => {
    const store = pendingStore(() => false)
    expect(store.orphans()).toEqual([])
    store.add('a')
    store.add('b')
    store.add('a')
    expect(store.orphans().sort()).toEqual(['a', 'b'])
    store.remove('b')
    expect(store.orphans()).toEqual(['a'])
  })

  it('records each conversation as its own `<pid>-<id>` marker, so other processes\' records are never rewritten', () => {
    const store = pendingStore((pid) => pid === process.pid)
    store.add('a')
    // Another Orbit process records its own conversation in the same folder meanwhile.
    writeFileSync(join(store.dir, '424242-b'), '')
    const other = statSync(join(store.dir, '424242-b')).ino
    store.add('c')
    store.remove('a')
    expect(readdirSync(store.dir).sort()).toEqual([`${process.pid}-c`, '424242-b'].sort())
    // Untouched: the same file, not one written back by this process.
    expect(statSync(join(store.dir, '424242-b')).ino).toBe(other)
    expect(store.orphans()).toEqual(['b'])
    // Anything else in the folder is not a record.
    writeFileSync(join(store.dir, 'notes.txt'), '')
    expect(store.orphans()).toEqual(['b'])
  })

  it('looks agy up only when there is something to sweep, and keeps an id whose removal fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const store = pendingStore(() => false)
    const bin = vi.fn(async () => '/fake/agy')
    expect(await sweepConversations(store, bin, async () => {})).toBe(0)
    expect(bin).not.toHaveBeenCalled()
    store.add('keep')
    store.add('drop')
    const removed = await sweepConversations(store, bin, async (_b, id) => {
      if (id === 'keep') throw new Error('busy')
    })
    expect(removed).toBe(1)
    expect(store.orphans()).toEqual(['keep'])
    warn.mockRestore()
  })

  it("removes only the conversations of a process that is gone; a live process's marker is left to it", async () => {
    const store = pendingStore((pid) => pid === process.pid)
    mkdirSync(store.dir, { recursive: true })
    writeFileSync(join(store.dir, '999999999-11111111-2222-4333-8444-555555555555'), '')
    writeFileSync(join(store.dir, `${process.pid}-22222222-2222-4333-8444-555555555555`), '')
    const forgotten: string[] = []
    expect(await sweepConversations(store, async () => '/fake/agy', async (_b, id) => void forgotten.push(id))).toBe(1)
    expect(forgotten).toEqual(['11111111-2222-4333-8444-555555555555'])
    expect(readdirSync(store.dir)).toEqual([`${process.pid}-22222222-2222-4333-8444-555555555555`])
  })
})

describe('forgetConversation', () => {
  /**
   * The committed fake agy, told what to do through the environment it inherits. Never a script written by the test: a
   * new executable's first run waits on macOS's machine-wide scan, seconds under a full suite (see the fixture).
   */
  const FAKE_AGY = join(__dirname, '../../fixtures/gemini/fake-agy')
  const fakeAgy = (env: { FAKE_AGY_LOG?: string; FAKE_AGY_STDERR?: string }) => {
    delete process.env['FAKE_AGY_LOG']
    delete process.env['FAKE_AGY_STDERR']
    Object.assign(process.env, env)
    return FAKE_AGY
  }
  afterEach(() => void fakeAgy({}))

  it('cleans the conversation with agy and removes its brain folder', async () => {
    const dir = tempDir('orbit-gemini-forget-')
    const brain = join(dir, 'brain')
    await mkdir(join(brain, CONVERSATION, '.system_generated'), { recursive: true })
    const log = join(dir, 'calls.txt')
    await forgetConversation(fakeAgy({ FAKE_AGY_LOG: log }), CONVERSATION, brain)
    expect(readFileSync(log, 'utf8').trim()).toBe(`conversations clean -y ${CONVERSATION}`)
    expect(existsSync(join(brain, CONVERSATION))).toBe(false)
  })

  it('a conversation agy does not know counts as removed; any other failure rejects', async () => {
    const dir = tempDir('orbit-gemini-forget-')
    const brain = join(dir, 'brain')
    await mkdir(join(brain, CONVERSATION), { recursive: true })
    // agy 1.5.22's answer for an unknown id.
    await forgetConversation(fakeAgy({ FAKE_AGY_STDERR: `Error: conversation "${CONVERSATION}" not found` }), CONVERSATION, brain)
    expect(existsSync(join(brain, CONVERSATION))).toBe(false)
    const broken = fakeAgy({ FAKE_AGY_STDERR: 'database is locked' })
    await expect(forgetConversation(broken, CONVERSATION, brain)).rejects.toThrow(/Command failed/)
  })

  it('only agy\'s diagnostic for this very id counts as removed: another "not found" stays pending', async () => {
    const dir = tempDir('orbit-gemini-forget-')
    const brain = join(dir, 'brain')
    await mkdir(join(brain, CONVERSATION), { recursive: true })
    for (const stderr of [
      'Error: config file not found',
      'Error: conversation "11111111-2222-4333-8444-555555555555" not found',
      `Error: conversation ${CONVERSATION} not found`,
    ]) {
      await expect(forgetConversation(fakeAgy({ FAKE_AGY_STDERR: stderr }), CONVERSATION, brain)).rejects.toThrow(/Command failed/)
    }
    // Left for the retry: its transcript folder is removed only once agy has let the conversation go.
    expect(existsSync(join(brain, CONVERSATION))).toBe(true)
  })

  it('refuses anything but a conversation UUID, so no other path is touched', async () => {
    await expect(forgetConversation('/fake/agy', '../..', '/tmp/x')).rejects.toThrow(/not an agy conversation id/)
  })
})
