import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { AGY_ACP_ARGS, GeminiAdapter, NOT_SIGNED_IN, type GeminiAdapterOptions } from '../../../src/main/providers/gemini/adapter'
import { agentPath, TOOLLESS_AGENT, TOOLLESS_AGENT_COMMANDS } from '../../../src/main/providers/gemini/agentDef'
import { GEMINI_PERMISSION_METHOD } from '../../../src/shared/pendingPrompt'
import { resolveGeminiBin } from '../../../src/main/providers/gemini/binary'
import { RequestGoneError, StoppedBeforeSendError } from '../../../src/main/providers/types'
import type { NormalizedEvent, RunConfig } from '../../../src/main/providers/types'
import { EventHub } from '../../../src/main/providers/common'
import { FakeAcpAgent, fixtureConfigOptions, fixtureSessionId, HOLD, loadAcpFixture, Reject } from './fakeAcpAgent'
import { deferred } from '../../deferred'
import { msg } from '../helpers'
import { sessionToolsServer } from '../../../src/main/sessionTools/launch'
import { CAPABILITIES_TOOL, INSTRUCTIONS, LOCAL_TOOL_NAMES, sessionToolsInstructions } from '../../../src/main/sessionTools/mcp'
import { SessionToolsServer } from '../../../src/main/sessionTools/server'
import { useTempOrbitHome, waitUntil } from '../../processes'

useTempOrbitHome()

type Json = Record<string, unknown>

/** The existing Gemini Auto permission set, pinned independently of MCP tool exposure. */
const AUTO_ORBIT_TOOLS = [
  'start_side_session', 'send_to_session', 'wait_for_session', 'read_session', 'list_side_sessions', 'session_cost',
  'notify', 'set_reminder', 'draft_pr_reviewer', 'draft_agent', 'list_managed_agents', 'read_managed_agent',
  'verify_managed_agent', 'request_managed_agent_action', 'orbit_update_status', 'check_orbit_update',
  'request_orbit_restart', 'start_parent_session', 'tracker_permissions',
]

const WRITE_AND_RUN = 'acp-write-and-run'
const STEER = 'acp-steer'
const SESSION = fixtureSessionId(loadAcpFixture(WRITE_AND_RUN))

/**
 * The run's folder: a real, empty one that is not where the recorded turn wrote (/tmp/orbit-acp-probe/ws), so under
 * auto that write is outside the folder and still asks, as the approval tests need.
 */
const WS = mkdtempSync(join(tmpdir(), 'orbit-gemini-ws-'))

/** Where the fake injection puts a folder's foreign skills: one folder per working folder, as refreshInjection keys them. */
const skillsFor = (folder: string) => join('/orbit/skills/gemini', basename(folder))

const cfg = (over: Partial<RunConfig> = {}): RunConfig => ({
  runId: 'run-1',
  folder: WS,
  model: 'gemini-4-hydrogen',
  permissionProfile: 'auto',
  ...over,
})

function setup(
  fixture: string | Json[],
  opts: ConstructorParameters<typeof FakeAcpAgent>[1] = {},
  configure?: (a: FakeAcpAgent, index: number) => void,
  over: Partial<GeminiAdapterOptions> = {},
) {
  const agents: FakeAcpAgent[] = []
  const spawned: { bin: string; args: string[]; cwd?: string }[] = []
  /** The folders whose injection folder was refreshed, in order. */
  const injected: string[] = []
  const adapter = new GeminiAdapter({
    binPath: '/fake/agy',
    env: {},
    instanceId: 'i',
    injectSkills: async (folder) => {
      injected.push(folder)
      return { dir: skillsFor(folder), skills: [] }
    },
    ...over,
    spawn: (bin, args, cwd) => {
      spawned.push({ bin, args, ...(cwd ? { cwd } : {}) })
      const a = new FakeAcpAgent(typeof fixture === 'string' ? loadAcpFixture(fixture) : fixture, agents.length === 0 ? opts : {})
      configure?.(a, agents.length)
      agents.push(a)
      return a.spawn()
    },
  })
  const events: { runId: string; e: NormalizedEvent }[] = []
  adapter.onEvent((runId, e) => events.push({ runId, e }))
  const types = () => events.map((x) => x.e.type).filter((t) => t !== 'heartbeat')
  const of = <T extends NormalizedEvent['type']>(t: T) => events.filter((x) => x.e.type === t).map((x) => x.e as Extract<NormalizedEvent, { type: T }>)
  const waitFor = (pred: () => boolean) => vi.waitFor(() => expect(pred()).toBe(true), { timeout: 3000 })
  const agent = () => agents[0]!
  /** A session/update notification from agy on the test's session. */
  const update = (u: Json) => agent().emitLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION, update: u } })
  /** A chunk of the agent's thought, streamed as agy streams one. */
  const thought = (text: string) => update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } })
  return { adapter, agents, agent, spawned, injected, events, types, of, waitFor, update, thought }
}

const configCalls = (a: FakeAcpAgent) => a.sent('session/set_config_option').map((m) => {
  const p = m['params'] as Json
  return [p['configId'], p['value']]
})

/** The orbit MCP server as a run with tools gets it, for its own run. */
const orbitServer = (runId: string) => ({ name: 'orbit', ...sessionToolsServer(runId, 'gemini'), env: [] })
/** agy never shows its model a server's instructions, so the orbit server's own are appended to the system prompt. */
const appended = { antigravity: { systemPrompt: { append: INSTRUCTIONS } } }
const fixtureTool = async () => 'Fixture'
const capabilityBindings = {
  start: fixtureTool, send: fixtureTool, wait: fixtureTool, read: fixtureTool, list: fixtureTool, cost: fixtureTool,
  notify: fixtureTool, capabilities: fixtureTool,
}
const appendedDiscovery = { antigravity: { systemPrompt: { append: expect.stringContaining(CAPABILITIES_TOOL) } } }

/** Where the recorded turn wrote, in both forms agy reported it (the request's location is the /private/tmp one). */
const RECORDED_WS = /(\/private)?\/tmp\/orbit-acp-probe\/ws/g

/**
 * The recorded write-and-run turn with its write moved: every /tmp/orbit-acp-probe/ws becomes `plain`, every
 * /private/tmp/orbit-acp-probe/ws becomes `resolved`; `edit` then changes the write's permission request, with its
 * `args` copy of the raw input dropped first (agy sends both; a request without `args` has only the one to check).
 */
function writeTurn(plain: string, resolved = plain, edit?: (toolCall: Json) => void): Json[] {
  const text = JSON.stringify(loadAcpFixture(WRITE_AND_RUN)).replace(RECORDED_WS, (_, priv?: string) => (priv ? resolved : plain))
  const fixture = JSON.parse(text) as Json[]
  const write = fixture.find((m) => m['method'] === GEMINI_PERMISSION_METHOD)!
  const call = (write['params'] as Json)['toolCall'] as Json
  if (edit) {
    delete call['args']
    edit(call)
  }
  return fixture
}

/**
 * Runs the write-and-run turn under auto in `folder` until its first card opens: whether the write asked (its card is
 * the first) or was allowed in-band (agy got allow, and the first card is the command's).
 */
async function autoWrite(folder: string, fixture: Json[], env: NodeJS.ProcessEnv = {}, extraFolders?: string[]) {
  const t = setup(fixture, {}, undefined, { env })
  await t.adapter.start(cfg({ folder, ...(extraFolders ? { extraFolders } : {}) }), msg('write it'))
  await t.waitFor(() => t.of('request.opened').length > 0)
  const first = t.of('request.opened')[0]!.prompt as { params: { toolCall: Json } }
  return { ...t, firstCard: first.params.toolCall['name'], writeAnswers: t.agent().responsesTo('1').map((r) => r['result']) }
}

const ALLOWED = { outcome: { outcome: 'selected', optionId: 'allow' } }
const tempDir = (prefix: string, under = tmpdir()) => realpathSync(mkdtempSync(join(under, prefix)))

describe('GeminiAdapter', () => {
  it('checks Max against the thinking levels returned after choosing Claude on Antigravity', async () => {
    const model = { id: 'model', type: 'select', options: [{ value: 'claude-opus-5-5' }] }
    const thought = { id: 'thought_level', type: 'select', options: [{ value: 'high' }] }
    const { adapter, agent } = setup(WRITE_AND_RUN, {}, (a) => {
      a.handlers.set('session/new', () => ({ sessionId: SESSION, configOptions: [model, thought] }))
      a.handlers.set('session/set_config_option', (params) => params['configId'] === 'model'
        ? { configOptions: [model, { ...thought, options: [...thought.options, { value: 'max' }] }] }
        : {})
    })
    await adapter.start(cfg({ model: 'claude-opus-5-5', effort: 'max' }), msg('Go'))
    expect(configCalls(agent())).toEqual([['model', 'claude-opus-5-5'], ['thought_level', 'max'], ['mode', 'auto']])
    await adapter.setEffort('run-1', 'high')
    await adapter.setEffort('run-1', 'max')
    expect(configCalls(agent()).slice(-2)).toEqual([['thought_level', 'high'], ['thought_level', 'max']])
    adapter.dispose()
  })

  it('starts a session and maps a real turn with two approvals to Orbit events', async () => {
    const { adapter, agent, spawned, events, types, of, waitFor } = setup(WRITE_AND_RUN)
    const { nativeRef } = await adapter.start(cfg({ effort: 'high' }), msg('Create a file hello.txt containing the word orbit'))
    expect(nativeRef).toBe(SESSION)
    expect(spawned).toEqual([{ bin: '/fake/agy', args: ['acp', '--disable-telemetry'] }])
    expect(AGY_ACP_ARGS).toContain('--disable-telemetry')

    const init = agent().sent('initialize')[0]!['params'] as Json
    expect(init['clientCapabilities']).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false })
    expect((init['clientInfo'] as Json)['name']).toBe('orbit')
    expect(agent().sent('session/new')[0]!['params']).toEqual({ cwd: WS, mcpServers: [], additionalDirectories: [skillsFor(WS)] })
    // Model, then effort, then the mode before the prompt goes out: Orbit's auto is agy's own auto mode, which asks
    // only before what it judges irreversible (what it does ask still comes to Orbit, as here).
    expect(configCalls(agent())).toEqual([['model', 'gemini-4-hydrogen'], ['thought_level', 'high'], ['mode', 'auto']])
    const order = agent().received.map((m) => m['method']).filter(Boolean)
    expect(order.indexOf('session/prompt')).toBeGreaterThan(order.lastIndexOf('session/set_config_option'))
    expect(agent().sent('session/prompt')[0]!['params']).toEqual({
      sessionId: SESSION,
      prompt: [{ type: 'text', text: 'Create a file hello.txt containing the word orbit' }],
    })

    // The write_file approval: agy's string id, the prompt verbatim.
    await waitFor(() => of('request.opened').length === 1)
    const first = of('request.opened')[0]!
    expect(first.providerRequestId).toBe('gi.1:1')
    expect(first.kind).toBe('approval')
    const prompt = first.prompt as { method: string; params: Json }
    expect(prompt.method).toBe(GEMINI_PERMISSION_METHOD)
    expect((prompt.params['toolCall'] as Json)['name']).toBe('write_file')
    await adapter.answer('run-1', 'gi.1:1', { kind: 'approval', decision: 'accept' })
    await waitFor(() => of('request.opened').length === 2)
    expect(of('request.opened')[1]!.providerRequestId).toBe('gi.1:2')
    await adapter.answer('run-1', 'gi.1:2', { kind: 'approval', decision: 'accept' })
    await waitFor(() => types().includes('turn.completed'))

    expect(agent().responsesTo('1')).toEqual([{ jsonrpc: '2.0', id: '1', result: { outcome: { outcome: 'selected', optionId: 'allow' } } }])
    expect(agent().responsesTo('2')).toEqual([{ jsonrpc: '2.0', id: '2', result: { outcome: { outcome: 'selected', optionId: 'allow' } } }])
    expect(types()).toEqual([
      'run.started', 'turn.started',
      'tool.started', 'request.opened', 'request.closed',
      'tool.started', 'request.opened', 'request.closed',
      'message', 'turn.completed',
    ])
    expect(events[0]).toEqual({ runId: 'run-1', e: { type: 'run.started', nativeRef: SESSION } })
    expect(of('tool.started')).toEqual([
      // The edit reads as its absolute file, not agy's title ("File ../../../../tmp/...", relative to agy's own folder).
      { type: 'tool.started', name: 'write_file', summary: '/tmp/orbit-acp-probe/ws/hello.txt', paths: ['/tmp/orbit-acp-probe/ws/hello.txt'] },
      { type: 'tool.started', name: 'run_command', summary: 'cat hello.txt' },
    ])
    expect(of('message')).toEqual([
      {
        type: 'message',
        role: 'assistant',
        text: 'Created [hello.txt](file:///tmp/orbit-acp-probe/ws/hello.txt) and ran `cat hello.txt`, which printed:\n\n```\norbit\n```',
        final: true,
      },
    ])
  })

  it('never repeats a request id across Orbit launches: a resumed run stores its ids beside the old ones', async () => {
    // Each launch's agy numbers its requests from 1 again; the same id after a relaunch was taken for the old answered
    // request (pending_requests is unique per run and id), so its approval never showed and the turn hung.
    const firstIds = async () => {
      const adapter = new GeminiAdapter({
        binPath: '/fake/agy',
        env: {},
        injectSkills: async (folder) => ({ dir: skillsFor(folder), skills: [] }),
        spawn: () => new FakeAcpAgent(loadAcpFixture(WRITE_AND_RUN)).spawn(),
      })
      const opened: string[] = []
      adapter.onEvent((_, e) => {
        if (e.type === 'request.opened') opened.push(e.providerRequestId)
      })
      await adapter.start(cfg(), msg('Create a file hello.txt containing the word orbit'))
      await vi.waitFor(() => expect(opened).toHaveLength(1), { timeout: 3000 })
      adapter.dispose()
      return opened[0]!
    }
    const [before, after] = [await firstIds(), await firstIds()]
    expect(before).toMatch(/:1$/)
    expect(after).toMatch(/:1$/)
    expect(after).not.toBe(before)
  })

  it('declines with the reject_once option, and a repeat answer is a no-op', async () => {
    const { adapter, agent, of, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    await adapter.answer('run-1', 'gi.1:1', { kind: 'approval', decision: 'decline' })
    await adapter.answer('run-1', 'gi.1:1', { kind: 'approval', decision: 'accept' })
    await waitFor(() => agent().responsesTo('1').length > 0)
    expect(agent().responsesTo('1')).toEqual([{ jsonrpc: '2.0', id: '1', result: { outcome: { outcome: 'selected', optionId: 'deny' } } }])
    expect(of('request.closed')).toEqual([{ type: 'request.closed', providerRequestId: 'gi.1:1' }])
  })

  it('uses only the explicit persistent ACP option on the matching delivery', async () => {
    const fixture = loadAcpFixture(WRITE_AND_RUN)
    const params = fixture.find(m => m.method === GEMINI_PERMISSION_METHOD)!.params as Json
    params.options = [{ optionId: 'pin', name: 'Always allow writes here', kind: 'allow_always' }]
    const { adapter, agent, of, waitFor } = setup(fixture)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    const { always } = of('request.opened')[0]!.prompt as { always: { generation: string; scope: string } }
    expect(always.scope).toEqual('Always allow writes here')
    await expect(adapter.answer('run-1', 'gi.1:1', { kind: 'approval', decision: 'acceptAlways', generation: 'old' })).rejects.toThrow('changed')
    await expect(adapter.answer('run-1', 'gi.1:1', { kind: 'approval', decision: 'accept' })).rejects.toThrow('no allow-once')
    await adapter.answer('run-1', 'gi.1:1', { kind: 'approval', decision: 'acceptAlways', generation: always.generation })
    await waitFor(() => agent().responsesTo('1').length > 0)
    expect(agent().responsesTo('1')[0]?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'pin' } })
  })

  it('never grants for the session: acceptForSession is refused and the request stays open', async () => {
    const { adapter, agent, of, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    await expect(adapter.answer('run-1', 'gi.1:1', { kind: 'approval', decision: 'acceptForSession' })).rejects.toThrow(/allow once or deny/)
    await expect(adapter.answer('run-1', 'gi.1:1', { kind: 'question', answers: {} })).rejects.toThrow(/needs a decision/)
    expect(agent().responsesTo('1')).toEqual([])
    // Still answerable once.
    await adapter.answer('run-1', 'gi.1:1', { kind: 'approval', decision: 'accept' })
    expect(of('request.closed')).toHaveLength(1)
  })

  it('answers for an unknown request reject with RequestGoneError', async () => {
    const { adapter, of, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    await expect(adapter.answer('run-1', 'gi.1:99', { kind: 'approval', decision: 'accept' })).rejects.toBeInstanceOf(RequestGoneError)
    await expect(adapter.answer('run-2', 'gi.1:1', { kind: 'approval', decision: 'accept' })).rejects.toBeInstanceOf(RequestGoneError)
  })

  it('full allows every request in-band with allow_once and opens none', async () => {
    const { adapter, agent, types, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg({ permissionProfile: 'full' }), msg('write it'))
    await waitFor(() => types().includes('turn.completed'))
    expect(types()).not.toContain('request.opened')
    expect(agent().responsesTo('1')[0]!['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(agent().responsesTo('2')[0]!['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(configCalls(agent())).toEqual([['model', 'gemini-4-hydrogen'], ['mode', 'default']])
  })

  it('ORBIT_FORCE_PROMPTS surfaces every request under full', async () => {
    const full = setup(WRITE_AND_RUN, {}, undefined, { env: { ORBIT_FORCE_PROMPTS: '1' } })
    await full.adapter.start(cfg({ permissionProfile: 'full' }), msg('write it'))
    await full.waitFor(() => full.of('request.opened').length === 1)
    expect(full.agent().responsesTo('1')).toEqual([])

    const auto = setup(WRITE_AND_RUN, {}, undefined, { env: { ORBIT_FORCE_PROMPTS: '1' } })
    await auto.adapter.start(cfg(), msg('write it'))
    expect(configCalls(auto.agent())).toEqual([['model', 'gemini-4-hydrogen'], ['mode', 'default']])
  })

  describe('auto allows Orbit\'s own session tools in-band, for a run that was given them', () => {
    // The turn's first request, recast as a call of `name` (kind other, as agy sends an MCP tool's).
    const asTool = (ws: string, name: string) =>
      writeTurn(ws, ws, (call) => {
        call['name'] = name
        call['kind'] = 'other'
        call['title'] = `Run ${name}`
      })
    const run = async (fixture: Json[], sessionTools: boolean, permissionProfile: 'auto' | 'full' = 'auto') => {
      const ws = tempDir('orbit-gemini-tools-')
      const t = setup(fixture, {}, undefined, { env: {} })
      await t.adapter.start(cfg({ folder: ws, permissionProfile, ...(sessionTools ? { sessionTools: true as const } : {}) }), msg('start one'))
      await t.waitFor(() => t.of('request.opened').length > 0)
      const first = t.of('request.opened')[0]!.prompt as { params: { toolCall: Json } }
      return { firstCard: first.params.toolCall['name'], answers: t.agent().responsesTo('1').map((r) => r['result']) }
    }

    it('keeps the existing Auto allowlist', () => {
      expect(LOCAL_TOOL_NAMES).toEqual(AUTO_ORBIT_TOOLS)
    })

    it.each(AUTO_ORBIT_TOOLS)('%s goes through with allow_once, asking nothing', async (tool) => {
      const ws = tempDir('orbit-gemini-tools-ws-')
      expect(await run(asTool(ws, `mcp_orbit_${tool}`), true)).toEqual({ firstCard: 'run_command', answers: [ALLOWED] })
    })

    it('asks for an Orbit tool in a run without the server', async () => {
      const ws = tempDir('orbit-gemini-tools-ws-')
      const name = 'mcp_orbit_start_side_session'
      expect(await run(asTool(ws, name), false)).toEqual({ firstCard: name, answers: [] })
    })

    it.each([
      'mcp_other_start_side_session',
      'mcp_orbit_request_project_tracker_approval',
      'mcp_orbit_create_linear_ticket',
      'mcp_orbit_complete_linear_ticket',
      `mcp_orbit_${CAPABILITIES_TOOL}`,
    ])('retains provider review for %s', async (name) => {
      const ws = tempDir('orbit-gemini-tools-ws-')
      expect(await run(asTool(ws, name), true)).toEqual({ firstCard: name, answers: [] })
    })
  })

  describe('auto allows an edit in-band only when every file it names is inside the run folder', () => {
    it('an edit inside the folder is allowed with allow_once and opens nothing; the command after it still asks', async () => {
      const ws = tempDir('orbit-gemini-in-')
      const t = await autoWrite(ws, writeTurn(ws))
      expect(t.writeAnswers).toEqual([ALLOWED])
      expect(t.firstCard).toBe('run_command')
      await t.adapter.answer('run-1', 'gi.1:2', { kind: 'approval', decision: 'accept' })
      await t.waitFor(() => t.types().includes('turn.completed'))
      expect(t.of('request.opened').map((r) => r.providerRequestId)).toEqual(['gi.1:2'])
      expect(t.of('request.closed').map((r) => r.providerRequestId)).toEqual(['gi.1:2'])
    })

    it('treats /tmp and /private/tmp as one place, whichever form the folder and the request use', async () => {
      // agy names the file /tmp/... in its input and diff but /private/tmp/... in its location, in one request.
      const real = tempDir('orbit-gemini-alias-', '/tmp')
      const short = real.replace(/^\/private/, '')
      expect(short).not.toBe(real)
      for (const folder of [short, real]) {
        const t = await autoWrite(folder, writeTurn(short, real))
        expect(t.writeAnswers).toEqual([ALLOWED])
        expect(t.firstCard).toBe('run_command')
      }
    })

    it('an edit outside the folder asks', async () => {
      const [ws, elsewhere] = [tempDir('orbit-gemini-in-'), tempDir('orbit-gemini-out-')]
      const t = await autoWrite(ws, writeTurn(elsewhere))
      expect(t.firstCard).toBe('write_file')
      expect(t.writeAnswers).toEqual([])
      expect(t.of('request.opened')[0]!.providerRequestId).toBe('gi.1:1')
    })

    it("an edit inside one of the run's extra folders is allowed as in its main folder; outside every folder, or protected, it asks", async () => {
      const [ws, extra, elsewhere] = [tempDir('orbit-gemini-in-'), tempDir('orbit-gemini-extra-'), tempDir('orbit-gemini-out-')]
      const inExtra = await autoWrite(ws, writeTurn(extra), {}, [extra])
      expect(inExtra.writeAnswers).toEqual([ALLOWED])
      expect(inExtra.firstCard).toBe('run_command')
      const outside = await autoWrite(ws, writeTurn(elsewhere), {}, [extra])
      expect(outside.firstCard).toBe('write_file')
      expect(outside.writeAnswers).toEqual([])
      // The same file with no extra folders asks: only the run's own folders count.
      expect((await autoWrite(ws, writeTurn(extra))).firstCard).toBe('write_file')
      const hook = join(extra, '.git/hooks/pre-commit')
      const protectedEdit = await autoWrite(ws, writeTurn(ws, ws, (call) => {
        call['locations'] = [{ path: hook }]
        call['rawInput'] = { Content: 'orbit\n', Overwrite: false, Path: hook }
        call['content'] = [{ type: 'diff', path: hook, newText: 'orbit\n' }]
      }), {}, [extra])
      expect(protectedEdit.firstCard).toBe('write_file')
    })

    it('an edit through a symlink inside the folder that points out of it asks', async () => {
      const [ws, elsewhere] = [tempDir('orbit-gemini-in-'), tempDir('orbit-gemini-out-')]
      symlinkSync(elsewhere, join(ws, 'out'))
      writeFileSync(join(elsewhere, 'target.txt'), 'x')
      symlinkSync(join(elsewhere, 'target.txt'), join(ws, 'link.txt'))
      symlinkSync(join(elsewhere, 'gone.txt'), join(ws, 'dangling.txt'))
      // A new file in a folder behind the link, an existing file that is a link, and a link to nothing yet.
      for (const file of ['out/new/hello.txt', 'link.txt', 'dangling.txt']) {
        const path = join(ws, file)
        const t = await autoWrite(ws, writeTurn(ws, ws, (call) => {
          call['locations'] = [{ path }]
          call['rawInput'] = { Path: path }
          call['content'] = [{ type: 'diff', path, newText: 'x' }]
        }))
        expect({ file, firstCard: t.firstCard, writeAnswers: t.writeAnswers }).toEqual({ file, firstCard: 'write_file', writeAnswers: [] })
      }
    })

    it('a new file in folders not made yet inside the folder is allowed', async () => {
      const ws = tempDir('orbit-gemini-in-')
      mkdirSync(join(ws, 'src'))
      const path = join(ws, 'src/deep/er/hello.txt')
      const t = await autoWrite(ws, writeTurn(ws, ws, (call) => {
        call['locations'] = [{ path }]
        call['rawInput'] = { Path: path, Content: 'x', Overwrite: false }
        call['content'] = [{ type: 'diff', path, newText: 'x' }]
      }))
      expect(t.writeAnswers).toEqual([ALLOWED])
    })

    it('an edit asks when any one path it names is outside, relative, or when it names none', async () => {
      const [ws, elsewhere] = [tempDir('orbit-gemini-in-'), tempDir('orbit-gemini-out-')]
      const cases: [string, (call: Json) => void][] = [
        ['raw input outside', (call) => void ((call['rawInput'] as Json)['Path'] = join(elsewhere, 'hello.txt'))],
        ['diff outside', (call) => void (((call['content'] as Json[])[0] as Json)['path'] = join(elsewhere, 'hello.txt'))],
        ['file_path outside', (call) => void ((call['rawInput'] as Json)['file_path'] = join(elsewhere, 'hello.txt'))],
        ['relative path', (call) => void ((call['rawInput'] as Json)['Path'] = 'hello.txt')],
        ['no paths', (call) => {
          delete call['locations']
          delete call['content']
          call['rawInput'] = { Content: 'orbit\n' }
        }],
      ]
      for (const [name, edit] of cases) {
        const t = await autoWrite(ws, writeTurn(ws, ws, edit))
        expect({ name, firstCard: t.firstCard, writeAnswers: t.writeAnswers }).toEqual({ name, firstCard: 'write_file', writeAnswers: [] })
      }
    })

    it('only edits: an in-folder request of another kind asks', async () => {
      const ws = tempDir('orbit-gemini-in-')
      const t = await autoWrite(ws, writeTurn(ws, ws, (call) => void (call['kind'] = 'delete')))
      expect(t.firstCard).toBe('write_file')
      expect(t.writeAnswers).toEqual([])
    })

    it('ORBIT_FORCE_PROMPTS surfaces an in-folder edit too', async () => {
      const ws = tempDir('orbit-gemini-in-')
      const t = await autoWrite(ws, writeTurn(ws), { ORBIT_FORCE_PROMPTS: '1' })
      expect(t.firstCard).toBe('write_file')
      expect(t.writeAnswers).toEqual([])
    })

    it('a turn interrupted while the paths resolve answers the edit cancelled, never allowed', async () => {
      const ws = tempDir('orbit-gemini-in-')
      let adapter: GeminiAdapter | null = null
      // The interrupt lands just after the adapter reads the request, before its path check (file system calls) can
      // finish. Listening from the next microtask puts this after the adapter's own reader, made once spawn returns.
      const t = setup(writeTurn(ws), {}, (agent) =>
        queueMicrotask(() =>
          agent.stdout.on('data', (chunk: Buffer) => {
            if (String(chunk).includes(GEMINI_PERMISSION_METHOD)) void adapter?.interrupt('run-1')
          }),
        ),
      )
      adapter = t.adapter
      await t.adapter.start(cfg({ folder: ws }), msg('write it'))
      await t.waitFor(() => t.agent().responsesTo('1').length > 0)
      expect(t.agent().responsesTo('1').map((r) => r['result'])).toEqual([{ outcome: { outcome: 'cancelled' } }])
      expect(t.types()).not.toContain('request.opened')
    })

    /** The recorded write moved to `path` in `ws`, with its raw input replaced by `rawInput` (Path added). */
    const writeAt = (ws: string, path: string, rawInput: Json = { Content: 'orbit\n', Overwrite: false }) =>
      writeTurn(ws, ws, (call) => {
        call['locations'] = [{ path }]
        call['rawInput'] = { ...rawInput, Path: path }
        call['content'] = [{ type: 'diff', path, newText: 'orbit\n' }]
      })
    const asked = (t: { firstCard: unknown; writeAnswers: unknown[] }) => t.firstCard !== 'run_command' && t.writeAnswers.length === 0

    it('a write_file inside the folder is still allowed, whatever its content holds', async () => {
      const ws = tempDir('orbit-gemini-in-')
      const t = await autoWrite(ws, writeAt(ws, join(ws, 'src/app.ts'), { Content: "import x from '../lib/x'\n// see /etc/hosts\n", Overwrite: true }))
      expect(t.writeAnswers).toEqual([ALLOWED])
    })

    it('an edit_file with its recorded schema inside the folder is still allowed', async () => {
      const ws = tempDir('orbit-gemini-in-')
      const path = join(ws, 'notes.txt')
      const t = await autoWrite(ws, writeTurn(ws, ws, (call) => {
        call['name'] = 'edit_file'
        call['title'] = 'File notes.txt'
        call['locations'] = [{ path }]
        call['rawInput'] = { Path: path, Replacement: 'a\nB/c', Target: 'a\nb/c' }
        call['content'] = [{ type: 'diff', path, newText: 'a\nB/c', oldText: 'a\nb/c' }]
      }))
      expect(t.writeAnswers).toEqual([ALLOWED])
    })

    it('a config or hook location inside the folder asks, in any case', async () => {
      const ws = tempDir('orbit-gemini-in-')
      mkdirSync(join(ws, '.git/hooks'), { recursive: true })
      const files = [
        '.git/hooks/pre-commit',
        '.GIT/hooks/pre-commit',
        '.envrc',
        '.vscode/tasks.json',
        '.github/workflows/ci.yml',
        'sub/.env.local',
        '.husky/pre-push',
        '.claude/settings.json',
        'pkg/.npmrc',
        '.pre-commit-config.yaml',
        '.yarnrc.yml',
        '.mcp.json',
        '.ssh/authorized_keys',
        '.zshenv',
        'Library/LaunchAgents/x.plist',
        '.local/bin/agy',
        '.githooks/pre-commit',
        '.github/actions/setup/action.yml',
      ]
      for (const file of files) {
        const t = await autoWrite(ws, writeAt(ws, join(ws, file)))
        expect({ file, asked: asked(t) }).toEqual({ file, asked: true })
      }
    })

    it('a path under a raw input key the tool does not have asks, wherever it sits', async () => {
      const ws = tempDir('orbit-gemini-in-')
      const path = join(ws, 'hello.txt')
      const cases: Json[] = [
        { Content: 'x', Overwrite: false, Backup: '/etc/passwd' },
        { Content: 'x', Overwrite: false, Extra: { nested: ['/etc/passwd'] } },
        { Content: 'x', Overwrite: false, Note: 'harmless' },
      ]
      for (const rawInput of cases) {
        const t = await autoWrite(ws, writeAt(ws, path, rawInput))
        expect({ rawInput, asked: asked(t) }).toEqual({ rawInput, asked: true })
      }
    })

    it('a path with a `..` in it asks, even one that reads as inside the folder', async () => {
      const [ws, elsewhere] = [tempDir('orbit-gemini-in-'), tempDir('orbit-gemini-out-')]
      // vendor/.. is ws by text, but the file system follows the link first: vendor/../pwn lands beside `elsewhere`.
      symlinkSync(join(elsewhere, 'shared'), join(ws, 'vendor'))
      mkdirSync(join(elsewhere, 'shared'))
      mkdirSync(join(ws, 'sub'))
      for (const path of [`${ws}/vendor/../pwn.txt`, `${ws}/sub/../hello.txt`]) {
        const t = await autoWrite(ws, writeAt(ws, path))
        expect({ path, asked: asked(t) }).toEqual({ path, asked: true })
      }
    })

    it('an edit whose args differ from its raw input asks', async () => {
      const ws = tempDir('orbit-gemini-in-')
      const path = join(ws, 'hello.txt')
      const t = await autoWrite(ws, writeTurn(ws, ws, (call) => {
        call['rawInput'] = { Path: path, Content: 'x', Overwrite: false }
        call['args'] = { Path: '/etc/passwd', Content: 'x', Overwrite: false }
        call['locations'] = [{ path }]
        call['content'] = [{ type: 'diff', path, newText: 'x' }]
      }))
      expect(t.writeAnswers).toEqual([])
    })

    it('an edit by a tool Orbit does not know asks, even inside the folder', async () => {
      const ws = tempDir('orbit-gemini-in-')
      const t = await autoWrite(ws, writeTurn(ws, ws, (call) => void (call['name'] = 'patch_file')))
      expect(t.writeAnswers).toEqual([])
      expect(t.firstCard).toBe('patch_file')
    })
  })

  it("setEffort sets the live session's thought_level before the next prompt", async () => {
    const { adapter, agent, types, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg({ effort: 'high', permissionProfile: 'full' }), msg('write it'))
    await adapter.interrupt('run-1')
    agent().handlers.set('session/prompt', () => ({ stopReason: 'end_turn' }))
    await adapter.setEffort('run-1', 'xhigh')
    // The same level again sends nothing more.
    await adapter.setEffort('run-1', 'xhigh')
    await adapter.send('run-1', msg('again'))
    await waitFor(() => types().includes('turn.completed'))
    expect(configCalls(agent())).toEqual([['model', 'gemini-4-hydrogen'], ['thought_level', 'high'], ['mode', 'default'], ['thought_level', 'xhigh']])
    expect((agent().sent('session/set_config_option').at(-1)!['params'] as Json)['sessionId']).toBe(SESSION)
    const order = agent().received.map((m) => m['method']).filter(Boolean)
    expect(order.lastIndexOf('session/prompt')).toBeGreaterThan(order.lastIndexOf('session/set_config_option'))
  })

  it('setEffort(null), after a switch to a model whose default effort is none, keeps the thought_level: agy always holds one', async () => {
    const { adapter, agent, types, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg({ effort: 'high', permissionProfile: 'full' }), msg('write it'))
    await adapter.interrupt('run-1')
    agent().handlers.set('session/prompt', () => ({ stopReason: 'end_turn' }))
    await adapter.setEffort('run-1', null)
    await adapter.send('run-1', msg('again'))
    await waitFor(() => types().includes('turn.completed'))
    expect(configCalls(agent())).toEqual([['model', 'gemini-4-hydrogen'], ['thought_level', 'high'], ['mode', 'default']])
    // Back to the level it holds: nothing to send.
    await adapter.setEffort('run-1', 'high')
    expect(configCalls(agent())).toHaveLength(3)
  })

  it('setEffort waits for a message being sent, so that message keeps its level and the next one takes the new', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-gemini-img-'))
    const path = join(dir, 'a.png')
    writeFileSync(path, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const { adapter, agent } = setup(WRITE_AND_RUN)
    await adapter.start(cfg({ effort: 'high', permissionProfile: 'full' }), msg('write it'))
    await adapter.interrupt('run-1')
    agent().handlers.set('session/prompt', () => ({ stopReason: 'end_turn' }))
    // Its image loads before it goes out, so the change is asked while it is being prepared.
    const sent = adapter.send('run-1', { text: 'look', images: [{ path, mediaType: 'image/png' }] })
    const changed = adapter.setEffort('run-1', 'low')
    await Promise.all([sent, changed])
    const order = agent().received.map((m) => m['method']).filter(Boolean)
    expect(order.lastIndexOf('session/set_config_option')).toBeGreaterThan(order.lastIndexOf('session/prompt'))
    expect(configCalls(agent()).at(-1)).toEqual(['thought_level', 'low'])
  })

  it('rechecks a guarded settings change after waiting behind another provider operation', async () => {
    const { adapter, agent } = setup(WRITE_AND_RUN)
    await adapter.start(cfg({ effort: 'high', permissionProfile: 'full' }), msg('write it'))
    const before = configCalls(agent())
    let enabled = true
    const guard = () => { if (!enabled) throw new Error('Access changed') }
    const change = adapter.setEffort('run-1', 'low', guard)
    enabled = false
    await expect(change).rejects.toThrow('Access changed')
    expect(configCalls(agent())).toEqual(before)
  })

  it('going back to the level a session is at, while a change away from it is still out, is not skipped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-gemini-img-'))
    const path = join(dir, 'a.png')
    writeFileSync(path, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const { adapter, agent } = setup(WRITE_AND_RUN)
    await adapter.start(cfg({ effort: 'high', permissionProfile: 'full' }), msg('write it'))
    await adapter.interrupt('run-1')
    agent().handlers.set('session/prompt', () => ({ stopReason: 'end_turn' }))
    // A message being prepared holds both changes, so the second is asked while the session is still at high.
    const sent = adapter.send('run-1', { text: 'look', images: [{ path, mediaType: 'image/png' }] })
    const away = adapter.setEffort('run-1', 'low')
    const back = adapter.setEffort('run-1', 'high')
    await Promise.all([sent, away, back])
    expect(configCalls(agent()).slice(-2)).toEqual([['thought_level', 'low'], ['thought_level', 'high']])
  })

  it('an effort agy refuses mid-session rejects with its reason, and the session keeps its level; with no session it is a no-op', async () => {
    const { adapter, agent, agents } = setup(WRITE_AND_RUN)
    await adapter.setEffort('run-1', 'low')
    expect(agents).toHaveLength(0) // no agy started for a run with no session
    await adapter.start(cfg({ effort: 'high', permissionProfile: 'full' }), msg('write it'))
    await expect(adapter.setEffort('run-1', 'ultra')).rejects.toThrow('Gemini effort ultra is not available on this account. It offers: low, medium, high, xhigh')
    agent().handlers.set('session/set_config_option', () => new Reject('busy', -32603))
    await expect(adapter.setEffort('run-1', 'low')).rejects.toThrow('Gemini effort low was refused: busy')
    // Still high: asking for high again sends nothing.
    const before = agent().sent('session/set_config_option').length
    await adapter.setEffort('run-1', 'high')
    expect(agent().sent('session/set_config_option')).toHaveLength(before)
  })

  it("setModel sets the live session's model option before the next prompt, refusing one agy does not offer", async () => {
    // A recorded session whose account offers a second model.
    const fixture = loadAcpFixture(WRITE_AND_RUN)
    const options = fixtureConfigOptions(fixture) as { id: string; options: { value: string; name: string }[] }[]
    options.find((o) => o.id === 'model')!.options.push({ value: 'gemini-4-helium', name: 'Gemini 4 Helium' })
    const { adapter, agent, types, waitFor } = setup(fixture)
    await adapter.setModel('run-1', 'gemini-4-helium') // no session: a no-op
    await adapter.start(cfg({ effort: 'high', permissionProfile: 'full' }), msg('write it'))
    await adapter.interrupt('run-1')
    agent().handlers.set('session/prompt', () => ({ stopReason: 'end_turn' }))
    await expect(adapter.setModel('run-1', 'gemini-4-carbon')).rejects.toThrow(
      'Gemini model gemini-4-carbon is not available on this account. It offers: gemini-4-hydrogen, gemini-4-helium',
    )
    await adapter.setModel('run-1', 'gemini-4-helium')
    await adapter.setModel('run-1', 'gemini-4-helium') // the same model again sends nothing more
    await adapter.send('run-1', msg('again'))
    await waitFor(() => types().includes('turn.completed'))
    expect(configCalls(agent())).toEqual([['model', 'gemini-4-hydrogen'], ['thought_level', 'high'], ['mode', 'default'], ['model', 'gemini-4-helium']])
    const order = agent().received.map((m) => m['method']).filter(Boolean)
    expect(order.lastIndexOf('session/prompt')).toBeGreaterThan(order.lastIndexOf('session/set_config_option'))
    agent().handlers.set('session/set_config_option', () => new Reject('busy', -32603))
    await expect(adapter.setModel('run-1', 'gemini-4-hydrogen')).rejects.toThrow('Gemini model gemini-4-hydrogen was refused: busy')
    // Still on Helium: asking for it again sends nothing.
    const before = agent().sent('session/set_config_option').length
    await adapter.setModel('run-1', 'gemini-4-helium')
    expect(agent().sent('session/set_config_option')).toHaveLength(before)
  })

  it('an unknown model fails the start naming the models the account offers, before the run starts', async () => {
    const { adapter, agent, types } = setup(WRITE_AND_RUN)
    await expect(adapter.start(cfg({ model: 'gemini-4-carbon' }), msg('hi'))).rejects.toThrow(
      'Gemini model gemini-4-carbon is not available on this account. It offers: gemini-4-hydrogen',
    )
    expect(configCalls(agent())).toEqual([])
    expect(agent().sent('session/prompt')).toEqual([])
    expect(types()).toEqual([])
  })

  it('an effort the account does not offer fails the same way', async () => {
    const { adapter } = setup(WRITE_AND_RUN)
    await expect(adapter.start(cfg({ effort: 'turbo' }), msg('hi'))).rejects.toThrow('Gemini effort turbo is not available on this account. It offers: low, medium, high, xhigh')
  })

  it('a config value agy refuses fails with its reason', async () => {
    const { adapter } = setup(WRITE_AND_RUN, {}, (a) => a.handlers.set('session/set_config_option', () => new Reject('Unknown model ID: gemini-4-hydrogen', -32602)))
    await expect(adapter.start(cfg(), msg('hi'))).rejects.toThrow('Gemini model gemini-4-hydrogen was refused: Unknown model ID: gemini-4-hydrogen')
  })

  it('auth required on session/new says how to sign in', async () => {
    const { adapter, types } = setup(WRITE_AND_RUN, {}, (a) => a.handlers.set('session/new', () => new Reject('Authentication required', -32000)))
    await expect(adapter.start(cfg(), msg('hi'))).rejects.toThrow(NOT_SIGNED_IN)
    expect(NOT_SIGNED_IN).toBe('Sign in to the Antigravity CLI: run `agy` in a terminal')
    expect(types()).toEqual([])
  })

  it('sends image blocks before the text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-gemini-img-'))
    const path = join(dir, 'a.png')
    writeFileSync(path, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const { adapter, agent } = setup(WRITE_AND_RUN)
    await adapter.start(cfg({ permissionProfile: 'full' }), { text: 'what is this', images: [{ path, mediaType: 'image/png' }] })
    expect((agent().sent('session/prompt')[0]!['params'] as Json)['prompt']).toEqual([
      { type: 'image', mimeType: 'image/png', data: 'iVBORw==' },
      { type: 'text', text: 'what is this' },
    ])
  })

  it('an image-only message sends no text block', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-gemini-img-'))
    const path = join(dir, 'b.jpg')
    writeFileSync(path, Buffer.from('jpeg'))
    const { adapter, agent } = setup(WRITE_AND_RUN)
    await adapter.start(cfg({ permissionProfile: 'full' }), { text: '', images: [{ path, mediaType: 'image/jpeg' }] })
    expect((agent().sent('session/prompt')[0]!['params'] as Json)['prompt']).toEqual([{ type: 'image', mimeType: 'image/jpeg', data: Buffer.from('jpeg').toString('base64') }])
  })

  it('sends PDFs as lines naming their saved paths ahead of the text, not as image blocks, and never reads them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-gemini-pdf-'))
    const png = join(dir, 'a.png')
    writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    // Not on disk: agy reads it by path, so Orbit does not.
    const pdf = { path: join(dir, 'missing.pdf'), mediaType: 'application/pdf' as const, name: 'Q3 report.pdf' }
    const { adapter, agent } = setup(WRITE_AND_RUN)
    await adapter.start(cfg({ permissionProfile: 'full' }), { text: 'Compare', images: [pdf, { path: png, mediaType: 'image/png' }] })
    expect((agent().sent('session/prompt')[0]!['params'] as Json)['prompt']).toEqual([
      { type: 'image', mimeType: 'image/png', data: 'iVBORw==' },
      { type: 'text', text: `Attached file "Q3 report.pdf": ${pdf.path}\n\nCompare` },
    ])
    const only = setup(WRITE_AND_RUN)
    await only.adapter.start(cfg({ permissionProfile: 'full' }), { text: '', images: [pdf] })
    expect((only.agent().sent('session/prompt')[0]!['params'] as Json)['prompt']).toEqual([{ type: 'text', text: `Attached file "Q3 report.pdf": ${pdf.path}` }])
  })

  it('sends any other file as an Attached file line too, and never reads it', async () => {
    // Neither is on disk: agy reads them by path.
    const csv = { path: '/orbit/attachments/e.csv', mediaType: 'text/csv', name: 'q3.csv' }
    const pdf = { path: '/orbit/attachments/c.pdf', mediaType: 'application/pdf' as const, name: 'Q3 report.pdf' }
    const { adapter, agent } = setup(WRITE_AND_RUN)
    await adapter.start(cfg({ permissionProfile: 'full' }), { text: 'Compare', images: [csv, pdf] })
    expect((agent().sent('session/prompt')[0]!['params'] as Json)['prompt']).toEqual([
      { type: 'text', text: `Attached file "q3.csv": ${csv.path}\nAttached file "Q3 report.pdf": ${pdf.path}\n\nCompare` },
    ])
  })

  it('interrupt cancels the open request and the turn, keeps the text so far, and drops the late resolution', async () => {
    const { adapter, agent, types, of, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    await adapter.interrupt('run-1')
    await adapter.interrupt('run-1') // nothing left to interrupt: never throws
    expect(agent().responsesTo('1')).toEqual([{ jsonrpc: '2.0', id: '1', result: { outcome: { outcome: 'cancelled' } } }])
    expect(agent().sent('session/cancel')).toEqual([{ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SESSION } }])
    // The fake resolves the prompt cancelled at once, as agy does; that late resolution emits nothing.
    await new Promise((r) => setTimeout(r, 50))
    expect(types()).toEqual(['run.started', 'turn.started', 'tool.started', 'request.opened'])
    await expect(adapter.answer('run-1', 'gi.1:1', { kind: 'approval', decision: 'accept' })).resolves.toBeUndefined() // already answered (cancelled)
  })

  it('a send after an interrupt starts a new turn on the same session', async () => {
    const { adapter, agent, types, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg({ permissionProfile: 'full' }), msg('write it'))
    await adapter.interrupt('run-1')
    agent().handlers.set('session/prompt', () => ({ stopReason: 'end_turn' }))
    await adapter.send('run-1', msg('again'))
    await waitFor(() => types().includes('turn.completed'))
    expect(types().filter((t) => t === 'turn.started')).toHaveLength(2)
    expect(types().filter((t) => t === 'turn.completed')).toHaveLength(1)
    expect(agent().sent('session/prompt')).toHaveLength(2)
  })

  it('abandons native setup on grant withdrawal and ignores a late session id', async () => {
    let newId: unknown
    const { adapter, agent, types, waitFor } = setup(WRITE_AND_RUN, {}, a => a.handlers.set('session/new', (_p, id) => ((newId = id), HOLD)))
    const grant = new AbortController()
    const pending = adapter.start(cfg({ permissionProfile: 'full' }), { ...msg('start'), startSignal: grant.signal }, grant.signal)
    await waitFor(() => newId !== undefined)
    grant.abort()
    await expect(pending).rejects.toBeInstanceOf(StoppedBeforeSendError)
    agent().emitLine({ jsonrpc: '2.0', id: newId, result: { sessionId: SESSION, configOptions: fixtureConfigOptions(loadAcpFixture(WRITE_AND_RUN)) } })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(agent().sent('session/set_config_option')).toEqual([])
    expect(agent().sent('session/prompt')).toEqual([])
    expect(types()).toEqual([])
    await expect(adapter.send('run-1', msg('later'))).rejects.toThrow('No live Gemini session')
  })

  it('a Stop while the run starts sends no prompt: agy never works under an interrupted run', async () => {
    let newId: unknown
    const { adapter, agent, types, waitFor } = setup(WRITE_AND_RUN, {}, (a) => a.handlers.set('session/new', (_p, id) => ((newId = id), HOLD)))
    // The start's signal, which the supervisor aborts as a Stop begins.
    const stop = new AbortController()
    const started = adapter.start(cfg({ permissionProfile: 'full' }), msg('write it'), stop.signal)
    await waitFor(() => newId !== undefined)
    stop.abort()
    await adapter.interrupt('run-1')
    agent().emitLine({ jsonrpc: '2.0', id: newId, result: { sessionId: SESSION, configOptions: fixtureConfigOptions(loadAcpFixture(WRITE_AND_RUN)) } })
    // Refused, so the run records its first message as not sent.
    await expect(started).rejects.toBeInstanceOf(StoppedBeforeSendError)
    await new Promise((r) => setTimeout(r, 30))
    expect(agent().sent('session/prompt')).toEqual([])
    expect(types()).toEqual(['run.started'])
    // The session lives on: the next message starts its first turn.
    agent().handlers.set('session/prompt', () => ({ stopReason: 'end_turn' }))
    await adapter.send('run-1', msg('now'))
    await waitFor(() => types().includes('turn.completed'))
    expect(agent().sent('session/prompt')).toHaveLength(1)
  })

  it('a Stop while a continue resumes the session drops every message sent on that resume; the next one goes out', async () => {
    let resumeId: unknown
    const { adapter, agent, types, waitFor } = setup(WRITE_AND_RUN, {}, (a) => a.handlers.set('session/resume', (_p, id) => ((resumeId = id), HOLD)))
    const rc = { ...cfg({ permissionProfile: 'full' }), nativeRef: SESSION }
    // Two continues share one resume (a steer sent while the first is still resuming), each with its send's signal.
    const sends = [new AbortController(), new AbortController()]
    const resumed = Promise.all([adapter.resume(rc), adapter.resume(rc)])
    await waitFor(() => resumeId !== undefined)
    for (const s of sends) s.abort()
    await adapter.interrupt('run-1')
    agent().emitLine({ jsonrpc: '2.0', id: resumeId, result: { configOptions: fixtureConfigOptions(loadAcpFixture(WRITE_AND_RUN)) } })
    await resumed
    const stopped = [adapter.send('run-1', msg('stopped 1'), sends[0]!.signal), adapter.send('run-1', msg('stopped 2'), sends[1]!.signal)]
    for (const sent of stopped) await expect(sent).rejects.toBeInstanceOf(StoppedBeforeSendError)
    expect(agent().sent('session/prompt')).toEqual([])
    expect(types()).toEqual([])
    await new Promise((r) => setImmediate(r))
    agent().handlers.set('session/prompt', () => ({ stopReason: 'end_turn' }))
    await adapter.send('run-1', msg('again'))
    await waitFor(() => types().includes('turn.completed'))
    expect(agent().sent('session/prompt')).toHaveLength(1)
  })

  it.each(['session/resume', 'session/set_config_option'])('withdraws a resume during %s and ignores the late result', async (method) => {
    let resumeId: unknown
    const { adapter, agent, waitFor } = setup(WRITE_AND_RUN, {}, (a) => a.handlers.set(method, (_p, id) => ((resumeId = id), HOLD)))
    const cancel = new AbortController()
    const resumed = adapter.resume({ ...cfg(), nativeRef: SESSION }, cancel.signal)
    await waitFor(() => resumeId !== undefined)
    cancel.abort()
    await expect(resumed).rejects.toBeInstanceOf(StoppedBeforeSendError)
    agent().emitLine({ jsonrpc: '2.0', id: resumeId, result: { configOptions: fixtureConfigOptions(loadAcpFixture(WRITE_AND_RUN)) } })
    await expect(adapter.send('run-1', msg('late'))).rejects.toThrow(/No live Gemini session/)
  })

  it('a Stop during a resume that then fails holds back nothing later', async () => {
    let resumeId: unknown
    const { adapter, agent, types, waitFor } = setup(WRITE_AND_RUN, {}, (a) => a.handlers.set('session/resume', (_p, id) => ((resumeId = id), HOLD)))
    const rc = { ...cfg({ permissionProfile: 'full' }), nativeRef: SESSION }
    const failed = adapter.resume(rc)
    await waitFor(() => resumeId !== undefined)
    await adapter.interrupt('run-1')
    agent().emitLine({ jsonrpc: '2.0', id: resumeId, error: { code: -32603, message: 'Failed to read session' } })
    await expect(failed).rejects.toThrow('Failed to read session')
    await new Promise((r) => setImmediate(r))
    // A later continue: this resume succeeds, and its message goes out.
    agent().handlers.set('session/resume', () => ({ configOptions: fixtureConfigOptions(loadAcpFixture(WRITE_AND_RUN)) }))
    agent().handlers.set('session/prompt', () => ({ stopReason: 'end_turn' }))
    await adapter.resume(rc)
    await adapter.send('run-1', msg('later'))
    await waitFor(() => types().includes('turn.completed'))
    expect(agent().sent('session/prompt')).toHaveLength(1)
  })

  it("a send right after an interrupt waits for the cancelled prompt, so the old turn's late text never joins the new one", async () => {
    const { adapter, agent, of, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    agent().holdCancel = true
    await adapter.interrupt('run-1')
    const sent = adapter.send('run-1', msg('again'))
    await new Promise((r) => setTimeout(r, 30))
    expect(agent().sent('session/prompt')).toHaveLength(1)
    // agy streams the cancelled turn's last words before it resolves the prompt.
    agent().emitLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LATE' } } } })
    await new Promise((r) => setTimeout(r, 30))
    agent().releaseCancel()
    await sent
    await waitFor(() => agent().sent('session/prompt').length === 2)
    agent().emitLine({ jsonrpc: '2.0', id: agent().sent('session/prompt')[1]!['id'], result: { stopReason: 'end_turn' } })
    await waitFor(() => of('turn.completed').length === 1)
    expect(of('message').map((m) => m.text).join('')).not.toContain('LATE')
  })

  it('a send refuses when agy never ends the stopped turn, rather than mixing its output into a new one', async () => {
    const { adapter, agents } = setup(WRITE_AND_RUN, {}, (a) => void (a.holdCancel = true), { drainTimeoutMs: 50 })
    await adapter.start(cfg(), msg('write it'))
    await vi.waitFor(() => expect(agents[0]!.sent('session/prompt')).toHaveLength(1))
    await adapter.interrupt('run-1')
    await expect(adapter.send('run-1', msg('again'))).rejects.toThrow('agy has not ended the stopped Gemini turn yet; send again in a moment')
    expect(agents[0]!.sent('session/prompt')).toHaveLength(1)
    // A send stopped while it waits is refused as stopped, not reported as a timeout.
    const stop = new AbortController()
    const waiting = adapter.send('run-1', msg('stopped while waiting'), stop.signal)
    stop.abort()
    await adapter.interrupt('run-1')
    await expect(waiting).rejects.toBeInstanceOf(StoppedBeforeSendError)
    expect(agents[0]!.sent('session/prompt')).toHaveLength(1)
    // Once agy ends it, the next send goes out.
    agents[0]!.releaseCancel()
    agents[0]!.handlers.set('session/prompt', () => ({ stopReason: 'end_turn' }))
    await adapter.send('run-1', msg('again'))
    expect(agents[0]!.sent('session/prompt')).toHaveLength(2)
    adapter.dispose()
  })

  it('a send after a failed prompt goes out: the failure drops only messages already on their way', async () => {
    const { adapter, agent, of, waitFor } = setup(WRITE_AND_RUN, {}, (a) => a.handlers.set('session/prompt', () => new Reject('Internal error: quota exhausted', -32603)))
    await adapter.start(cfg(), msg('first'))
    await waitFor(() => of('run.failed').length === 1)
    expect(agent().sent('session/prompt')).toHaveLength(1)
    agent().handlers.set('session/prompt', () => ({ stopReason: 'end_turn' }))
    await adapter.send('run-1', msg('after the failure'))
    expect(agent().sent('session/prompt')).toHaveLength(2)
  })

  it('a refused steer fails the run and cancels the turn agy is still running, answering its requests', async () => {
    const { adapter, agent, of, types, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    agent().handlers.set('session/prompt', () => new Reject('Invalid params: unsupported image type', -32602))
    let confirmed: Promise<boolean> | undefined
    await adapter.send('run-1', { ...msg('steer'), deliveryResult: result => { confirmed = result } })
    await waitFor(() => of('run.failed').length === 1)
    await expect(confirmed).resolves.toBe(false)
    expect(of('run.failed')[0]!.message).toBe('Gemini turn failed: Invalid params: unsupported image type')
    expect(agent().sent('session/cancel')).toHaveLength(1)
    expect(agent().responsesTo('1')).toEqual([{ jsonrpc: '2.0', id: '1', result: { outcome: { outcome: 'cancelled' } } }])
    // The first prompt resolving cancelled after that completes nothing.
    await new Promise((r) => setTimeout(r, 30))
    expect(types()).not.toContain('turn.completed')
  })

  it('narration before a tool call is kept as a partial message, and streaming beats the heartbeat', async () => {
    const { adapter, agent, events, of, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    const update = (u: Json) => agent().emitLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION, update: u } })
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Now I will run it.' } })
    update({ sessionUpdate: 'tool_call', toolCallId: 't9', name: 'run_command', kind: 'execute', title: 'ls', rawInput: { CommandLine: 'ls' }, status: 'pending' })
    await waitFor(() => of('tool.started').length === 2)
    const order = events.map((x) => x.e).filter((e) => e.type === 'message' || e.type === 'tool.started')
    expect(order.slice(-2)).toEqual([
      { type: 'message', role: 'assistant', text: 'Now I will run it.', final: false },
      expect.objectContaining({ type: 'tool.started', name: 'run_command' }),
    ])
    expect(events.some((x) => x.e.type === 'heartbeat')).toBe(true)
  })

  it('a thought streamed in chunks emits its headline once, as soon as it is whole, and each step its own', async () => {
    const { adapter, events, of, waitFor, update, thought } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    const tools = of('tool.started').length
    // The heading closes in the second chunk: the headline goes out then, while the agent still thinks, before any tool call.
    thought('**Checking the layout')
    thought(' constraints**\n\nThe row clips')
    await waitFor(() => of('thought').length === 1)
    expect(of('thought')).toEqual([{ type: 'thought', text: 'Checking the layout constraints' }])
    expect(of('tool.started')).toHaveLength(tools)
    // The rest of the same thought is not said again.
    thought(' at ninety characters.\nSo the column is fixed.\n')
    update({ sessionUpdate: 'tool_call', toolCallId: 't9', name: 'run_command', kind: 'execute', title: 'ls', rawInput: { CommandLine: 'ls' }, status: 'pending' })
    // After the tool call the next thinking is its own: its first line, once ended.
    thought('Reading the output.')
    thought(' It lists the files.\nThen the build.')
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'It ran.' } })
    // A thought whose first line never ended says nothing once message text moves the step on.
    thought('Half a')
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' All good.' } })
    update({ sessionUpdate: 'tool_call', toolCallId: 't10', name: 'run_command', kind: 'execute', title: 'pwd', rawInput: { CommandLine: 'pwd' }, status: 'pending' })
    await waitFor(() => of('tool.started').length === tools + 2)
    const order = events.map((x) => x.e).filter((e) => e.type === 'thought' || e.type === 'message' || e.type === 'tool.started')
    expect(order.slice(-5)).toEqual([
      { type: 'thought', text: 'Checking the layout constraints' },
      expect.objectContaining({ type: 'tool.started', summary: 'ls' }),
      { type: 'thought', text: 'Reading the output' },
      { type: 'message', role: 'assistant', text: 'It ran. All good.', final: false },
      expect.objectContaining({ type: 'tool.started', summary: 'pwd' }),
    ])
    // Each thought once: only the headline, never the thinking itself.
    expect(of('thought')).toHaveLength(2)
  })

  it('a short thought whose one line never ended says its headline at the tool call that follows it', async () => {
    const { adapter, agent, events, of, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    const update = (u: Json) => agent().emitLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION, update: u } })
    const tools = of('tool.started').length
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Listing the folder' } })
    update({ sessionUpdate: 'tool_call', toolCallId: 't9', name: 'run_command', kind: 'execute', title: 'ls', rawInput: { CommandLine: 'ls' }, status: 'pending' })
    await waitFor(() => of('tool.started').length === tools + 1)
    const order = events.map((x) => x.e).filter((e) => e.type === 'thought' || e.type === 'tool.started')
    expect(order.slice(-2)).toEqual([{ type: 'thought', text: 'Listing the folder' }, expect.objectContaining({ type: 'tool.started', summary: 'ls' })])
    expect(of('thought')).toHaveLength(1)
  })

  it("a long thought says each section's heading as it closes, never the same one twice in a row", async () => {
    const { adapter, events, of, waitFor, update, thought } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    const tools = of('tool.started').length
    thought('**Checking the layout**\n')
    await waitFor(() => of('thought').length === 1)
    // A body line longer than a headline is read, then the next heading split across chunks.
    thought(`The row clips at ninety characters. ${'x'.repeat(1_100)}`)
    thought('\n\n**Planning')
    await new Promise((r) => setTimeout(r, 30))
    expect(of('thought')).toEqual([{ type: 'thought', text: 'Checking the layout' }])
    thought(' the fix**\nWiden the column.\n')
    // The second heading goes out as it closes, while the agent still thinks, before any tool call.
    await waitFor(() => of('thought').length === 2)
    expect(of('tool.started')).toHaveLength(tools)
    // The same section heading again is not said again.
    thought('\n**Planning the fix**\nStill widening it.\n')
    update({ sessionUpdate: 'tool_call', toolCallId: 't9', name: 'run_command', kind: 'execute', title: 'ls', rawInput: { CommandLine: 'ls' }, status: 'pending' })
    await waitFor(() => of('tool.started').length === tools + 1)
    const order = events.map((x) => x.e).filter((e) => e.type === 'thought' || e.type === 'tool.started')
    expect(order.slice(-3)).toEqual([
      { type: 'thought', text: 'Checking the layout' },
      { type: 'thought', text: 'Planning the fix' },
      expect.objectContaining({ type: 'tool.started', summary: 'ls' }),
    ])
  })

  it('a heading after a plain first line is still read, and a bold run inside a line never stands for a heading', async () => {
    const { adapter, events, of, waitFor, update, thought } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    const tools = of('tool.started').length
    // The first line ends in the same chunk that opens a heading; the heading closes in the next.
    thought('Reading the files.\n**Planning')
    thought(' the fix**\nThe ')
    // Bold opening a chunk partway through a line, and bold after body text too long to hold, are no headings.
    thought('**important** part is the TTL.\n')
    thought(`${'x'.repeat(1_100)}`)
    thought(' **Not a heading**\n')
    thought('**Running the suite**\n')
    update({ sessionUpdate: 'tool_call', toolCallId: 't9', name: 'run_command', kind: 'execute', title: 'ls', rawInput: { CommandLine: 'ls' }, status: 'pending' })
    await waitFor(() => of('tool.started').length === tools + 1)
    const order = events.map((x) => x.e).filter((e) => e.type === 'thought' || e.type === 'tool.started')
    expect(order.slice(-4)).toEqual([
      { type: 'thought', text: 'Reading the files' },
      { type: 'thought', text: 'Planning the fix' },
      { type: 'thought', text: 'Running the suite' },
      expect.objectContaining({ type: 'tool.started', summary: 'ls' }),
    ])
    expect(of('thought')).toHaveLength(3)
  })

  it('reads an indented first line once its words reach the read length, never dropping it first', async () => {
    const { adapter, of, waitFor, thought } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    // 1025 characters held, 1022 once its indent is set aside: past the read length raw, short of it in words.
    thought(`\n  Weighing ${'the layout '.repeat(92)}x`)
    thought('and the row.')
    await waitFor(() => of('thought').length === 1)
    expect((of('thought')[0] as { text: string }).text.startsWith('Weighing the layout')).toBe(true)
  })

  it('reads past a code fence to the first line that says something, however the chunks fall, and a heading that ends the thought', async () => {
    const { adapter, events, of, waitFor, update, thought } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    const tool = (id: string, command: string) =>
      update({ sessionUpdate: 'tool_call', toolCallId: id, name: 'run_command', kind: 'execute', title: command, rawInput: { CommandLine: command }, status: 'pending' })
    const tools = of('tool.started').length
    thought('```ts\nconst width = 90\n```\n')
    tool('t9', 'ls')
    // The thought ends on a heading with no line after it: said at the tool call that follows.
    thought('**Checking the layout**\nIt clips.\n**Planning the fix**')
    tool('t10', 'pwd')
    await waitFor(() => of('tool.started').length === tools + 2)
    const order = events.map((x) => x.e).filter((e) => e.type === 'thought' || e.type === 'tool.started')
    expect(order.slice(-5)).toEqual([
      { type: 'thought', text: 'const width = 90' },
      expect.objectContaining({ type: 'tool.started', summary: 'ls' }),
      { type: 'thought', text: 'Checking the layout' },
      { type: 'thought', text: 'Planning the fix' },
      expect.objectContaining({ type: 'tool.started', summary: 'pwd' }),
    ])
  })

  it("message text says no pending thought, and the next step's thought is said afresh after a tool call", async () => {
    const { adapter, events, of, waitFor, update, thought } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    const text = (t: string) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } })
    const tool = (id: string, command: string) =>
      update({ sessionUpdate: 'tool_call', toolCallId: id, name: 'run_command', kind: 'execute', title: command, rawInput: { CommandLine: command }, status: 'pending' })
    const tools = of('tool.started').length
    thought('**Checking the layout**\nThe row clips.')
    text('It clips.')
    // An unended thought between message text says nothing, neither at the text nor at the tool call after it.
    thought('Half a')
    text(' Fixing it.')
    tool('t9', 'ls')
    // The same heading in the next step is that step's own, so it is said again.
    thought('**Checking the layout**\n')
    tool('t10', 'pwd')
    await waitFor(() => of('tool.started').length === tools + 2)
    const order = events.map((x) => x.e).filter((e) => e.type === 'thought' || e.type === 'message' || e.type === 'tool.started')
    expect(order.slice(-5)).toEqual([
      { type: 'thought', text: 'Checking the layout' },
      { type: 'message', role: 'assistant', text: 'It clips. Fixing it.', final: false },
      expect.objectContaining({ type: 'tool.started', summary: 'ls' }),
      { type: 'thought', text: 'Checking the layout' },
      expect.objectContaining({ type: 'tool.started', summary: 'pwd' }),
    ])
    expect(of('thought')).toHaveLength(2)
  })

  it('every thought chunk keeps the turn live, whether or not it says a headline', async () => {
    // The hub throttles heartbeats it sends; each call is what shows a chunk kept the turn live.
    const beats = vi.spyOn(EventHub.prototype, 'heartbeat')
    try {
      const { adapter, agent, of, waitFor } = setup(WRITE_AND_RUN)
      await adapter.start(cfg(), msg('write it'))
      await waitFor(() => of('request.opened').length === 1)
      const thought = (text: string) =>
        agent().emitLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } } } })
      const calls = () => beats.mock.calls.filter(([runId]) => runId === 'run-1').length
      const before = calls()
      thought('**Checking')
      thought(' the layout**\n')
      thought('The row clips.')
      await waitFor(() => calls() === before + 3)
      expect(of('thought')).toEqual([{ type: 'thought', text: 'Checking the layout' }])
    } finally {
      beats.mockRestore()
    }
  })

  it('narration before a thought is stored before it, so the thought stays the newest at the tool call', async () => {
    const { adapter, agent, events, of, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    const update = (u: Json) => agent().emitLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION, update: u } })
    const tools = of('tool.started').length
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me look.' } })
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Listing the folder' } })
    update({ sessionUpdate: 'tool_call', toolCallId: 't9', name: 'run_command', kind: 'execute', title: 'ls', rawInput: { CommandLine: 'ls' }, status: 'pending' })
    await waitFor(() => of('tool.started').length === tools + 1)
    const order = events.map((x) => x.e).filter((e) => e.type === 'thought' || e.type === 'message' || e.type === 'tool.started')
    // The board shows a thought only while no assistant message came after it (EVENT_THOUGHT_SQL).
    expect(order.slice(-3)).toEqual([
      { type: 'message', role: 'assistant', text: 'Let me look.', final: false },
      { type: 'thought', text: 'Listing the folder' },
      expect.objectContaining({ type: 'tool.started', summary: 'ls' }),
    ])
  })

  it('a steer keeps what agy said before it as its own message', async () => {
    const { adapter, agent, of, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    agent().emitLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Writing the file now.' } } } })
    await new Promise((r) => setTimeout(r, 30))
    agent().handlers.set('session/prompt', () => HOLD)
    await adapter.send('run-1', msg('steer'))
    expect(of('message')).toEqual([{ type: 'message', role: 'assistant', text: 'Writing the file now.', final: false }])
  })

  it('a failed prompt keeps the text agy streamed before it; an expired sign-in says how to sign in', async () => {
    const { adapter, agent, of, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    agent().emitLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Halfway' } } } })
    await new Promise((r) => setTimeout(r, 30))
    agent().emitLine({ jsonrpc: '2.0', id: agent().sent('session/prompt')[0]!['id'], error: { code: -32000, message: 'Authentication required' } })
    await waitFor(() => of('run.failed').length === 1)
    expect(of('message')).toEqual([{ type: 'message', role: 'assistant', text: 'Halfway', final: false }])
    expect(of('run.failed')[0]!.message).toBe(NOT_SIGNED_IN)
  })

  it('child death keeps the text agy streamed before it', async () => {
    const { adapter, agent, of, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    agent().emitLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Almost' } } } })
    await new Promise((r) => setTimeout(r, 30))
    agent().die(1)
    await waitFor(() => of('run.failed').length === 1)
    expect(of('message')).toEqual([{ type: 'message', role: 'assistant', text: 'Almost', final: false }])
  })

  it('a stop while a resume is out forgets the session that resume opens', async () => {
    let resumeId: unknown
    const { adapter, agent } = setup(WRITE_AND_RUN, {}, (a) => a.handlers.set('session/resume', (_p, id) => ((resumeId = id), HOLD)))
    const resumed = adapter.resume({ ...cfg(), nativeRef: SESSION })
    await vi.waitFor(() => expect(resumeId).toBeDefined())
    const stopped = adapter.stop('run-1')
    agent().emitLine({ jsonrpc: '2.0', id: resumeId, result: { configOptions: fixtureConfigOptions(loadAcpFixture(WRITE_AND_RUN)) } })
    await resumed
    await stopped
    await expect(adapter.send('run-1', msg('hi'))).rejects.toThrow(/No live Gemini session/)
  })

  describe('waiting for the child to spawn', () => {
    it('gives a queued child the full handshake deadline after spawn', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const { adapter, agent } = setup(WRITE_AND_RUN, { holdSpawn: true })
      try {
        const started = adapter.start(cfg(), msg('hi'))
        await vi.advanceTimersByTimeAsync(60_000)
        expect(agent().sent('initialize')).toHaveLength(0)
        agent().emit('spawn')
        await started
        expect(agent().sent('session/new')).toHaveLength(1)
      } finally {
        adapter.dispose()
        vi.useRealTimers()
      }
    })

    it('times an unanswered initialize from spawn', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const { adapter, agent } = setup(WRITE_AND_RUN, { holdSpawn: true }, (a) => a.handlers.set('initialize', () => HOLD))
      try {
        const failed = expect(adapter.start(cfg(), msg('hi'))).rejects.toThrow('did not respond to initialize within 30s')
        await vi.advanceTimersByTimeAsync(15_000)
        agent().emit('spawn')
        await vi.advanceTimersByTimeAsync(29_999)
        expect(agent().sent('initialize')).toHaveLength(1)
        expect(agent().killed).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        await failed
        expect(agent().killed).toBe(true)
      } finally {
        adapter.dispose()
        vi.useRealTimers()
      }
    })

    it('reports an early exit with the output before any deadline', async () => {
      const { adapter, agent } = setup(WRITE_AND_RUN, { holdSpawn: true }, (a) => a.die(1, ['bad configuration']))
      await expect(adapter.start(cfg(), msg('hi'))).rejects.toThrow(/exited .*bad configuration/s)
      expect(agent().sent('initialize')).toHaveLength(0)
    })

    it('Stop releases one waiter and quit ends the remaining resume', async () => {
      const { adapter, agent } = setup(WRITE_AND_RUN, { holdSpawn: true })
      const stop = new AbortController()
      const start = adapter.start(cfg(), msg('hi'), stop.signal)
      const resume = adapter.resume({ ...cfg({ runId: 'another' }), nativeRef: SESSION })
      await waitUntil(() => expect(agent()).toBeDefined(), start)
      stop.abort()
      await expect(start).rejects.toBeInstanceOf(StoppedBeforeSendError)
      expect(agent().killed).toBe(false)
      adapter.dispose()
      await expect(resume).rejects.toThrow('agy acp stopped')
      expect(agent().killed).toBe(true)
      expect(agent().sent('initialize')).toHaveLength(0)
    })
  })

  it('a setup call agy never answers fails within the deadline, and the next start spawns a fresh child', async () => {
    const { adapter, agents } = setup(WRITE_AND_RUN, {}, (a, i) => void (i === 0 && a.handlers.set('initialize', () => HOLD)), { callTimeoutMs: 50 })
    await expect(adapter.start(cfg({ permissionProfile: 'full' }), msg('hi'))).rejects.toThrow('agy acp did not respond to initialize within 50ms')
    await adapter.start(cfg({ permissionProfile: 'full' }), msg('hi'))
    expect(agents).toHaveLength(2)
    expect(agents[1]!.sent('session/new')).toHaveLength(1)
    adapter.dispose()
  })

  it('child death fails only the run mid-turn; an idle run on the same child is dropped silently', async () => {
    const t = setup(WRITE_AND_RUN)
    await t.adapter.start(cfg(), msg('write it'))
    await t.waitFor(() => t.of('request.opened').length === 1)
    // A second run on the same child, resumed and idle.
    await t.adapter.resume({ ...cfg({ runId: 'run-2' }), nativeRef: 'other-session' })
    t.agent().die(1, ['boom'])
    await t.waitFor(() => t.of('run.failed').length === 1)
    await new Promise((r) => setTimeout(r, 30))
    expect(t.events.filter((x) => x.e.type === 'run.failed').map((x) => x.runId)).toEqual(['run-1'])
    await expect(t.adapter.send('run-2', msg('hi'))).rejects.toThrow(/No live Gemini session/)
  })

  it.each(['stop', 'cancelled', 'refusal', 'end_turn'])('settles queued delivery on %s without waiting for a stopped prompt', async (result) => {
    const { adapter, agent, of, waitFor } = setup(WRITE_AND_RUN)
    let confirmed: Promise<boolean> | undefined
    await adapter.start(cfg(), { ...msg('write it'), deliveryResult: value => { confirmed = value } })
    await waitFor(() => of('request.opened').length === 1)
    const id = agent().sent('session/prompt')[0]!['id']
    if (result === 'stop') {
      await adapter.interrupt('run-1')
      await expect(confirmed).resolves.toBe(false)
    }
    agent().emitLine({ jsonrpc: '2.0', id, result: { stopReason: result === 'stop' ? 'end_turn' : result } })
    await expect(confirmed).resolves.toBe(result === 'end_turn')
    if (result === 'refusal' || result === 'cancelled') {
      await waitFor(() => of('turn.completed').length === 1)
      expect(of('turn.completed')[0]).toMatchObject({ interrupted: true })
    }
  })

  it('a turn that ends with a request still open closes its card', async () => {
    const { adapter, agent, of, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    const promptId = agent().sent('session/prompt')[0]!['id']
    agent().emitLine({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'refusal' } })
    await waitFor(() => of('turn.completed').length === 1)
    expect(of('request.closed')).toEqual([{ type: 'request.closed', providerRequestId: 'gi.1:1' }])
    await expect(adapter.answer('run-1', 'gi.1:1', { kind: 'approval', decision: 'accept' })).rejects.toBeInstanceOf(RequestGoneError)
  })

  it('a steer mid-turn keeps one turn: the superseded prompt resolving does not complete it', async () => {
    const { adapter, agent, types, of, waitFor } = setup(STEER)
    await adapter.start(cfg({ permissionProfile: 'full', effort: 'low' }), msg('Count from 1 to 40, one number per line, no tools.'))
    await waitFor(() => agent().awaiting('session/prompt'))
    expect(types()).toEqual(['run.started', 'turn.started'])
    const sent: number[] = []
    await adapter.send('run-1', { ...msg('Change of plan: stop counting and reply only STEERED.'),
      onSteerDispatch: () => sent.push(agent().sent('session/prompt').length) })
    expect(sent).toEqual([1])
    await waitFor(() => types().includes('turn.completed'))
    // The first prompt resolved end_turn as the steer arrived (recorded from agy 1.5.22); the turn ended with the second.
    const [first, second] = agent().sent('session/prompt').map((m) => m['id'])
    expect(first).not.toBe(second)
    // What agy said before the steer is its own partial message; the answer after it is the turn's final one.
    expect(types()).toEqual(['run.started', 'turn.started', 'message', 'message', 'turn.completed'])
    const [before, answer] = of('message')
    expect(before!.final).toBe(false)
    // Recorded: agy had said only "1" when the steer arrived, then went on counting before it obeyed.
    expect(before!.text).toBe('1')
    expect(answer!.final).toBe(true)
    expect(answer!.text.startsWith('\n2\n3')).toBe(true)
    expect(answer!.text.endsWith('40\n\nSTEERED')).toBe(true)
  })

  it('a send on an idle session starts a new turn; on no session it rejects', async () => {
    const { adapter, agent, types, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg({ permissionProfile: 'full' }), msg('write it'))
    await waitFor(() => types().includes('turn.completed'))
    agent().handlers.set('session/prompt', () => ({ stopReason: 'end_turn' }))
    await adapter.send('run-1', msg('again'))
    await waitFor(() => types().filter((t) => t === 'turn.completed').length === 2)
    expect(types().filter((t) => t === 'turn.started')).toHaveLength(2)
    await expect(adapter.send('run-9', msg('x'))).rejects.toThrow('No live Gemini session for run run-9')
  })

  it('a prompt error fails the run', async () => {
    const { adapter, of, waitFor } = setup(WRITE_AND_RUN, {}, (a) => a.handlers.set('session/prompt', () => new Reject('Internal error: quota exhausted', -32603)))
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => of('run.failed').length === 1)
    expect(of('run.failed')[0]!.message).toBe('Gemini turn failed: Internal error: quota exhausted')
    expect(of('turn.completed')).toEqual([])
  })

  it('resume is idempotent and de-duplicated, and configures the session again', async () => {
    const { adapter, agent } = setup(WRITE_AND_RUN, {}, (a) => {
      const resume = a.handlers.get('session/resume')!
      let calls = 0
      a.handlers.set('session/resume', (p, id) => {
        calls++
        // Answer the first one late, so the second resume arrives while it is out.
        if (calls === 1) {
          setTimeout(() => a.emitLine({ jsonrpc: '2.0', id: id as number, result: resume(p, id) as Json }), 20)
          return HOLD
        }
        return resume(p, id)
      })
    })
    const rc = { ...cfg({ effort: 'medium' }), nativeRef: SESSION }
    await Promise.all([adapter.resume(rc), adapter.resume(rc)])
    await adapter.resume(rc)
    expect(agent().sent('session/resume')).toHaveLength(1)
    expect(agent().sent('session/resume')[0]!['params']).toEqual({ sessionId: SESSION, cwd: WS, mcpServers: [], additionalDirectories: [skillsFor(WS)] })
    // A resumed session comes back in whatever mode it was left in (a terminal may have changed it): set again.
    expect(configCalls(agent())).toEqual([['model', 'gemini-4-hydrogen'], ['thought_level', 'medium'], ['mode', 'auto']])
  })

  it('a resume agy refuses rejects and leaves no session', async () => {
    const { adapter } = setup(WRITE_AND_RUN, {}, (a) => a.handlers.set('session/resume', () => new Reject('Failed to read session x; retry, or load it with session/load', -32603)))
    await expect(adapter.resume({ ...cfg(), nativeRef: 'x' })).rejects.toThrow(/Failed to read session x/)
    await expect(adapter.send('run-1', msg('hi'))).rejects.toThrow(/No live Gemini session/)
  })

  it('child death mid-turn fails the run with the stderr tail; the next resume starts a fresh child', async () => {
    const { adapter, agents, agent, of, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    agent().die(1, ['panic: out of quota'])
    await waitFor(() => of('run.failed').length === 1)
    expect(of('run.failed')[0]!.message).toBe('agy acp exited (code 1). Last stderr:\npanic: out of quota')
    await expect(adapter.answer('run-1', 'gi.1:1', { kind: 'approval', decision: 'accept' })).rejects.toBeInstanceOf(RequestGoneError)
    await adapter.resume({ ...cfg(), nativeRef: SESSION })
    expect(agents).toHaveLength(2)
    expect(agents[1]!.sent('session/resume')).toHaveLength(1)
    expect(of('run.failed')).toHaveLength(1)
  })

  it('child death while idle drops the session silently', async () => {
    const { adapter, agent, types, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg({ permissionProfile: 'full' }), msg('write it'))
    await waitFor(() => types().includes('turn.completed'))
    agent().die(0)
    await new Promise((r) => setTimeout(r, 30))
    expect(types()).not.toContain('run.failed')
    await expect(adapter.send('run-1', msg('hi'))).rejects.toThrow(/No live Gemini session/)
  })

  it('a server request other than a permission is refused; one for no live turn is answered cancelled', async () => {
    const { adapter, agent, of, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => of('request.opened').length === 1)
    agent().emitLine({ jsonrpc: '2.0', id: 'x1', method: 'fs/read_text_file', params: { sessionId: SESSION, path: '/etc/passwd' } })
    agent().emitLine({ jsonrpc: '2.0', id: 'x2', method: GEMINI_PERMISSION_METHOD, params: { sessionId: 'someone-else', options: [{ optionId: 'allow', kind: 'allow_once' }] } })
    await waitFor(() => agent().responsesTo('x2').length === 1)
    expect(agent().responsesTo('x1')[0]!['error']).toMatchObject({ code: -32601 })
    expect(agent().responsesTo('x2')[0]!['result']).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(of('request.opened')).toHaveLength(1)
  })

  it('stop interrupts and forgets the session; dispose kills the child without failing runs', async () => {
    const { adapter, agent, types, waitFor } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('write it'))
    await waitFor(() => types().includes('request.opened'))
    await adapter.stop('run-1')
    expect(agent().sent('session/cancel')).toHaveLength(1)
    await expect(adapter.send('run-1', msg('hi'))).rejects.toThrow(/No live Gemini session/)
    adapter.dispose()
    expect(agent().killed).toBe(true)
    await new Promise((r) => setTimeout(r, 30))
    expect(types()).not.toContain('run.failed')
  })

  it('session/new and session/resume carry the injection folder', async () => {
    const other = tempDir('orbit-gemini-other-')
    const { adapter, agent, injected } = setup(WRITE_AND_RUN)
    await adapter.start(cfg({ permissionProfile: 'full' }), msg('write it'))
    expect(agent().sent('session/new')[0]!['params']).toEqual({ cwd: WS, mcpServers: [], additionalDirectories: [skillsFor(WS)] })
    // A resume (agy loads the folder's skills on session/resume too, probed live) carries its own run's folder.
    await adapter.resume({ ...cfg({ runId: 'run-2', folder: other }), nativeRef: SESSION })
    expect(agent().sent('session/resume')[0]!['params']).toEqual({
      sessionId: SESSION,
      cwd: other,
      mcpServers: [],
      additionalDirectories: [skillsFor(other)],
    })
    expect(injected[0]).toBe(WS)
    expect(injected.at(-1)).toBe(other)
  })

  describe('extra folders', () => {
    const A = tempDir('orbit-gemini-extra-a-')
    const B = tempDir('orbit-gemini-extra-b-')

    it('session/new, session/fork and session/resume carry them after the injection folder', async () => {
      const FORK = '7d0c5a2e-4b1f-4c8e-9a3d-2f6e8b1c0d94'
      const { adapter, agent } = setup(WRITE_AND_RUN, {}, (a) =>
        a.handlers.set('session/fork', () => ({ sessionId: FORK, configOptions: fixtureConfigOptions(loadAcpFixture(WRITE_AND_RUN)) })),
      )
      const dirs = [skillsFor(WS), A, B]
      await adapter.start(cfg({ permissionProfile: 'full', extraFolders: [A, B] }), msg('write it'))
      expect(agent().sent('session/new')[0]!['params']).toEqual({ cwd: WS, mcpServers: [], additionalDirectories: dirs })
      await adapter.start(cfg({ runId: 'run-2', forkFrom: SESSION, extraFolders: [A, B] }), msg('go on'))
      expect(agent().sent('session/fork')[0]!['params']).toEqual({ sessionId: SESSION, cwd: WS, mcpServers: [], additionalDirectories: dirs })
      await adapter.resume({ ...cfg({ runId: 'run-3', extraFolders: [A, B] }), nativeRef: SESSION })
      expect(agent().sent('session/resume')[0]!['params']).toEqual({ sessionId: SESSION, cwd: WS, mcpServers: [], additionalDirectories: dirs })
    })

    it("the terminal opens agy's TUI with the injection folder, then each extra folder, as --add-dir", async () => {
      const { adapter } = setup(WRITE_AND_RUN)
      const launch = await adapter.terminalLaunch({ ...cfg({ extraFolders: [A, B] }), nativeRef: SESSION })
      expect(launch.file).toBe('/fake/agy')
      expect(launch.args).toEqual(['--conversation', SESSION, '--add-dir', skillsFor(WS), '--add-dir', A, '--add-dir', B])
      // None: only the injection folder.
      expect((await adapter.terminalLaunch({ ...cfg(), nativeRef: SESSION })).args).toEqual(['--conversation', SESSION, '--add-dir', skillsFor(WS)])
    })

    /** Answers the write-and-run turn's two cards under auto, then waits for it to complete. */
    async function finishTurn(t: ReturnType<typeof setup>) {
      await t.waitFor(() => t.of('request.opened').length === 1)
      await t.adapter.answer('run-1', 'gi.1:1', { kind: 'approval', decision: 'accept' })
      await t.waitFor(() => t.of('request.opened').length === 2)
      await t.adapter.answer('run-1', 'gi.1:2', { kind: 'approval', decision: 'accept' })
      await t.waitFor(() => t.types().includes('turn.completed'))
    }

    // Probed 2026-12-09, agy 1.5.27: session/resume of a session already loaded in the child takes an added folder but
    // never drops a removed one; a resume in a new child holds exactly the list given. So a changed list moves the
    // session to a new child, as a relaunch does for Claude.
    it("a changed list moves the idle session to a new agy child at the send's resume, with the new list; the old child ends", async () => {
      const t = setup(WRITE_AND_RUN)
      await t.adapter.start(cfg({ extraFolders: [A] }), msg('write it'))
      await finishTurn(t)
      await t.adapter.resume({ ...cfg({ extraFolders: [B], effort: 'high' }), nativeRef: SESSION })
      expect(t.agents).toHaveLength(2)
      expect(t.agents[0]!.killed).toBe(true)
      expect(t.agents[0]!.sent('session/resume')).toHaveLength(0)
      expect(t.agents[1]!.sent('session/resume').map((m) => m['params'])).toEqual([
        { sessionId: SESSION, cwd: WS, mcpServers: [], additionalDirectories: [skillsFor(WS), B] },
      ])
      // Configured as any resumed session is.
      expect(configCalls(t.agents[1]!)).toEqual([['model', 'gemini-4-hydrogen'], ['thought_level', 'high'], ['mode', 'auto']])
      // The send goes to the session in the new child, and the old child's end failed nothing.
      await t.adapter.send('run-1', msg('and now?'))
      await t.waitFor(() => t.agents[1]!.sent('session/prompt').length === 1)
      expect(t.agents[0]!.sent('session/prompt')).toHaveLength(1)
      expect(t.of('run.failed')).toEqual([])
    })

    it('the same list in another order, or none both times, keeps the session in its child', async () => {
      const t = setup(WRITE_AND_RUN)
      await t.adapter.start(cfg({ extraFolders: [A, B] }), msg('write it'))
      await finishTurn(t)
      await t.adapter.resume({ ...cfg({ extraFolders: [B, A] }), nativeRef: SESSION })
      const u = setup(WRITE_AND_RUN)
      await u.adapter.start(cfg(), msg('write it'))
      await finishTurn(u)
      await u.adapter.resume({ ...cfg({ extraFolders: [] }), nativeRef: SESSION })
      for (const x of [t, u]) {
        expect(x.agents).toHaveLength(1)
        expect(x.agent().killed).toBe(false)
        expect(x.agent().sent('session/resume')).toHaveLength(0)
      }
    })

    it('while its turn runs the session stays in its child (a send steers it); the send after the turn moves it', async () => {
      const t = setup(WRITE_AND_RUN)
      await t.adapter.start(cfg({ extraFolders: [A] }), msg('write it'))
      await t.waitFor(() => t.of('request.opened').length === 1)
      await t.adapter.resume({ ...cfg({ extraFolders: [A, B] }), nativeRef: SESSION })
      expect(t.agents).toHaveLength(1)
      expect(t.agent().sent('session/resume')).toHaveLength(0)
      await finishTurn(t)
      await t.adapter.resume({ ...cfg({ extraFolders: [A, B] }), nativeRef: SESSION })
      expect(t.agents).toHaveLength(2)
      expect(t.agents[1]!.sent('session/resume').map((m) => (m['params'] as Json)['additionalDirectories'])).toEqual([[skillsFor(WS), A, B]])
    })

    it("another run's turn keeps the old child running until it ends; then that child ends and its idle sessions resume in the new one", async () => {
      const t = setup(WRITE_AND_RUN)
      await t.adapter.start(cfg(), msg('write it'))
      await t.waitFor(() => t.of('request.opened').length === 1)
      // run-2 idle in the same child, then its list changes.
      await t.adapter.resume({ ...cfg({ runId: 'run-2', extraFolders: [A] }), nativeRef: 'other-session' })
      await t.adapter.resume({ ...cfg({ runId: 'run-2', extraFolders: [B] }), nativeRef: 'other-session' })
      expect(t.agents).toHaveLength(2)
      expect(t.agents[1]!.sent('session/resume').map((m) => m['params'])).toEqual([
        { sessionId: 'other-session', cwd: WS, mcpServers: [], additionalDirectories: [skillsFor(WS), B] },
      ])
      // run-1's turn goes on in the old child, cards and all.
      expect(t.agents[0]!.killed).toBe(false)
      await finishTurn(t)
      await t.waitFor(() => t.agents[0]!.killed)
      expect(t.of('run.failed')).toEqual([])
      // run-1, idle, was let go with the old child: its next send's resume opens it in the new one.
      await expect(t.adapter.send('run-1', msg('hi'))).rejects.toThrow(/No live Gemini session/)
      await t.adapter.resume({ ...cfg(), nativeRef: SESSION })
      expect(t.agents).toHaveLength(2)
      expect(t.agents[1]!.sent('session/resume').map((m) => (m['params'] as Json)['sessionId'])).toEqual(['other-session', SESSION])
    })

    it('a session Orbit let go (a terminal handoff) but agy still holds is resumed in a new child when its list changed', async () => {
      const t = setup(WRITE_AND_RUN, {}, undefined, { env: {} })
      await t.adapter.start(cfg({ permissionProfile: 'full', extraFolders: [A] }), msg('write it'))
      await t.waitFor(() => t.types().includes('turn.completed'))
      await t.adapter.stepAside('run-1')
      await t.adapter.resume({ ...cfg(), nativeRef: SESSION })
      expect(t.agents).toHaveLength(2)
      expect(t.agents[0]!.killed).toBe(true)
      expect(t.agents[0]!.sent('session/resume')).toHaveLength(0)
      expect(t.agents[1]!.sent('session/resume').map((m) => (m['params'] as Json)['additionalDirectories'])).toEqual([[skillsFor(WS)]])
      // With the list it was loaded with, the same child takes it back.
      const u = setup(WRITE_AND_RUN)
      await u.adapter.start(cfg({ permissionProfile: 'full', extraFolders: [A] }), msg('write it'))
      await u.waitFor(() => u.types().includes('turn.completed'))
      await u.adapter.stepAside('run-1')
      await u.adapter.resume({ ...cfg({ extraFolders: [A] }), nativeRef: SESSION })
      expect(u.agents).toHaveLength(1)
      expect(u.agent().sent('session/resume')).toHaveLength(1)
    })

    /** setup whose injection holds its next call open until `gate` is resolved, once armed. */
    function gated() {
      let armed: Promise<void> | null = null
      let reached = false
      const t = setup(WRITE_AND_RUN, {}, undefined, {
        injectSkills: async (folder) => {
          const wait = armed
          armed = null
          if (wait) {
            reached = true
            await wait
          }
          return { dir: skillsFor(folder), skills: [] }
        },
      })
      const arm = () => {
        const gate = deferred()
        armed = gate.promise
        reached = false
        return { open: () => gate.resolve(), reached: () => reached }
      }
      return { ...t, arm }
    }

    it("a start being prepared on a child another run's folder change retires still opens and runs there", async () => {
      const t = gated()
      await t.adapter.resume({ ...cfg({ runId: 'run-2', extraFolders: [A] }), nativeRef: 'other-session' })
      const gate = t.arm()
      const started = t.adapter.start(cfg({ permissionProfile: 'full' }), msg('write it'))
      await t.waitFor(gate.reached)
      await t.adapter.resume({ ...cfg({ runId: 'run-2', extraFolders: [B] }), nativeRef: 'other-session' })
      expect(t.agents).toHaveLength(2)
      expect(t.agents[0]!.killed).toBe(false)
      gate.open()
      expect((await started).nativeRef).toBe(SESSION)
      expect(t.agents[0]!.sent('session/new')).toHaveLength(1)
      await t.waitFor(() => t.types().includes('turn.completed'))
      expect(t.of('run.failed')).toEqual([])
      // Nothing out on it any more: the retired child ends.
      await t.waitFor(() => t.agents[0]!.killed)
    })

    it("a message being prepared on a child another run's folder change retires is still sent there", async () => {
      const t = gated()
      await t.adapter.start(cfg({ permissionProfile: 'full' }), msg('write it'))
      await t.waitFor(() => t.types().includes('turn.completed'))
      await t.adapter.resume({ ...cfg({ runId: 'run-2', extraFolders: [A] }), nativeRef: 'other-session' })
      const gate = t.arm()
      const sent = t.adapter.send('run-1', msg('and now?'))
      await t.waitFor(gate.reached)
      await t.adapter.resume({ ...cfg({ runId: 'run-2', extraFolders: [B] }), nativeRef: 'other-session' })
      expect(t.agents).toHaveLength(2)
      expect(t.agents[0]!.killed).toBe(false)
      gate.open()
      await sent
      expect(t.agents[0]!.sent('session/prompt')).toHaveLength(2)
      expect(t.of('run.failed')).toEqual([])
    })

    it("a resume being prepared on a child another run's folder change retires opens the session in the new child", async () => {
      const t = gated()
      await t.adapter.resume({ ...cfg({ runId: 'run-2', extraFolders: [A] }), nativeRef: 'other-session' })
      const gate = t.arm()
      const resumed = t.adapter.resume({ ...cfg({ permissionProfile: 'full' }), nativeRef: SESSION })
      await t.waitFor(gate.reached)
      await t.adapter.resume({ ...cfg({ runId: 'run-2', extraFolders: [B] }), nativeRef: 'other-session' })
      expect(t.agents).toHaveLength(2)
      gate.open()
      await resumed
      // The retired child ends with nothing on it; the session lives in the new one, so the send that follows reaches it.
      await t.waitFor(() => t.agents[0]!.killed)
      expect(t.agents[1]!.sent('session/resume').map((m) => (m['params'] as Json)['sessionId'])).toEqual(['other-session', SESSION])
      await t.adapter.send('run-1', msg('write it'))
      await t.waitFor(() => t.agents[1]!.sent('session/prompt').length === 1)
      expect(t.of('run.failed')).toEqual([])
    })

    it('dispose ends a retired child still running a turn, with the current one', async () => {
      const t = setup(WRITE_AND_RUN)
      await t.adapter.start(cfg(), msg('write it'))
      await t.waitFor(() => t.of('request.opened').length === 1)
      await t.adapter.resume({ ...cfg({ runId: 'run-2', extraFolders: [A] }), nativeRef: 'other-session' })
      await t.adapter.resume({ ...cfg({ runId: 'run-2', extraFolders: [B] }), nativeRef: 'other-session' })
      expect(t.agents[0]!.killed).toBe(false)
      t.adapter.dispose()
      expect(t.agents.map((a) => a.killed)).toEqual([true, true])
    })

    it("foldersChanged moves an idle session out of its child at once; mid-turn it waits for the send after the turn", async () => {
      const t = setup(WRITE_AND_RUN)
      await t.adapter.start(cfg({ extraFolders: [A] }), msg('write it'))
      await t.waitFor(() => t.of('request.opened').length === 1)
      t.adapter.foldersChanged('run-1', [A, B])
      expect(t.agent().killed).toBe(false)
      await finishTurn(t)
      // The same list as loaded: nothing moves.
      t.adapter.foldersChanged('run-1', [A])
      expect(t.agent().killed).toBe(false)
      t.adapter.foldersChanged('run-1', [A, B])
      expect(t.agent().killed).toBe(true)
      await expect(t.adapter.send('run-1', msg('hi'))).rejects.toThrow(/No live Gemini session/)
      await t.adapter.resume({ ...cfg({ extraFolders: [A, B] }), nativeRef: SESSION })
      expect(t.agents[1]!.sent('session/resume').map((m) => (m['params'] as Json)['additionalDirectories'])).toEqual([[skillsFor(WS), A, B]])
    })

    it('a resume asked with a newer list while one is out moves the session it opened to a new child with that list', async () => {
      const t = setup(WRITE_AND_RUN)
      const first = t.adapter.resume({ ...cfg({ extraFolders: [A, B] }), nativeRef: SESSION })
      const second = t.adapter.resume({ ...cfg({ extraFolders: [A] }), nativeRef: SESSION })
      await Promise.all([first, second])
      // The second resume's list is the one the session holds once both are done.
      expect(t.agents.at(-1)!.sent('session/resume').map((m) => (m['params'] as Json)['additionalDirectories']).at(-1)).toEqual([skillsFor(WS), A])
      expect(t.agents[0]!.killed).toBe(true)
      await t.adapter.send('run-1', msg('and now?'))
      await t.waitFor(() => t.agents.at(-1)!.sent('session/prompt').length === 1)
      expect(t.agents).toHaveLength(2)
    })

    it('a resume agy answers with an error still counts as loading its list: a later list without one of its folders moves the session', async () => {
      // The second child refuses its first session/resume after taking it, as a timeout or a late error would.
      const t = setup(WRITE_AND_RUN, {}, (a, index) => {
        if (index === 1) a.handlers.set('session/resume', () => new Reject('Internal error: resume answered late', -32603))
      })
      await t.adapter.start(cfg({ permissionProfile: 'full', extraFolders: [A] }), msg('write it'))
      await t.waitFor(() => t.types().includes('turn.completed'))
      await t.adapter.stepAside('run-1')
      await expect(t.adapter.resume({ ...cfg({ extraFolders: [A, B] }), nativeRef: SESSION })).rejects.toThrow(/resume answered late/)
      expect(t.agents).toHaveLength(2)
      await t.adapter.resume({ ...cfg({ extraFolders: [A] }), nativeRef: SESSION })
      expect(t.agents).toHaveLength(3)
      expect(t.agents[1]!.killed).toBe(true)
      expect(t.agents[2]!.sent('session/resume').map((m) => (m['params'] as Json)['additionalDirectories'])).toEqual([[skillsFor(WS), A]])
    })

    it('a start whose child is retired and ended while it awaits the handshake opens in the new child', async () => {
      const t = setup(WRITE_AND_RUN)
      await t.adapter.resume({ ...cfg({ runId: 'run-2', extraFolders: [A] }), nativeRef: 'other-session' })
      // The start reaches its child's handshake, then run-2's change retires that child, idle, which ends it at once.
      const started = t.adapter.start(cfg({ permissionProfile: 'full' }), msg('write it'))
      t.adapter.foldersChanged('run-2', [B])
      expect(t.agents[0]!.killed).toBe(true)
      expect((await started).nativeRef).toBe(SESSION)
      expect(t.agents).toHaveLength(2)
      expect(t.agents[0]!.sent('session/new')).toHaveLength(0)
      expect(t.agents[1]!.sent('session/new')).toHaveLength(1)
      await t.waitFor(() => t.types().includes('turn.completed'))
      expect(t.of('run.failed')).toEqual([])
    })

    it("a retired child that dies mid-turn fails that turn's run, as the current child's death does", async () => {
      const t = setup(WRITE_AND_RUN)
      await t.adapter.start(cfg(), msg('write it'))
      await t.waitFor(() => t.of('request.opened').length === 1)
      await t.adapter.resume({ ...cfg({ runId: 'run-2', extraFolders: [A] }), nativeRef: 'other-session' })
      await t.adapter.resume({ ...cfg({ runId: 'run-2', extraFolders: [B] }), nativeRef: 'other-session' })
      t.agents[0]!.die(1, ['panic: gone'])
      await t.waitFor(() => t.of('run.failed').length === 1)
      expect(t.events.filter((x) => x.e.type === 'run.failed').map((x) => x.runId)).toEqual(['run-1'])
      expect(t.of('run.failed')[0]!.message).toBe('agy acp exited (code 1). Last stderr:\npanic: gone')
    })
  })

  it('an injection that fails fails the start and the resume loudly, with no session left and nothing sent (D1)', async () => {
    const { adapter, agent } = setup(WRITE_AND_RUN, {}, undefined, {
      injectSkills: async () => {
        throw new Error('skills folder unwritable')
      },
    })
    await expect(adapter.start(cfg({ permissionProfile: 'full' }), msg('write it'))).rejects.toThrow('skills folder unwritable')
    expect(agent().sent('session/new')).toHaveLength(0)
    expect(agent().sent('session/prompt')).toHaveLength(0)
    await expect(adapter.resume({ ...cfg({ runId: 'run-2' }), nativeRef: SESSION })).rejects.toThrow('skills folder unwritable')
    expect(agent().sent('session/resume')).toHaveLength(0)
    await expect(adapter.send('run-2', msg('hi'))).rejects.toThrow(/No live Gemini session/)
  })

  it('each prompt refreshes the injection folder first', async () => {
    // How many prompts had gone out when each refresh began; a refresh is held while `gate` is set, failed by `fail`.
    const atRefresh: number[] = []
    let gate: ReturnType<typeof deferred<string>> | null = null
    let fail: Error | null = null
    const t = setup(WRITE_AND_RUN, {}, undefined, {
      injectSkills: (folder) => {
        atRefresh.push(t.agents[0]?.sent('session/prompt').length ?? 0)
        if (fail) return Promise.reject(fail)
        return (gate ? gate.promise : Promise.resolve(skillsFor(folder))).then((dir) => ({ dir, skills: [] }))
      },
    })
    await t.adapter.start(cfg({ permissionProfile: 'full' }), msg('write it'))
    await t.waitFor(() => t.types().includes('turn.completed'))
    // One for session/new, then one before the first prompt.
    expect(atRefresh).toEqual([0, 0])
    expect(t.agent().sent('session/prompt')).toHaveLength(1)

    t.agent().handlers.set('session/prompt', () => ({ stopReason: 'end_turn' }))
    gate = deferred<string>()
    const sent = t.adapter.send('run-1', msg('again'))
    await t.waitFor(() => atRefresh.length === 3)
    // The refresh is held (its gate never opens here), so no wait could let the prompt out before it.
    await new Promise((r) => setImmediate(r))
    // Held behind the refresh: the prompt goes out only once the folder is current.
    expect(t.agent().sent('session/prompt')).toHaveLength(1)
    gate.resolve(skillsFor(WS))
    await sent
    await t.waitFor(() => t.agent().sent('session/prompt').length === 2)
    expect(atRefresh).toEqual([0, 0, 1])

    // A refresh that fails fails the send, and nothing goes out.
    fail = new Error('EACCES: permission denied, mkdir skills')
    await expect(t.adapter.send('run-1', msg('third'))).rejects.toThrow('EACCES: permission denied, mkdir skills')
    await new Promise((r) => setImmediate(r))
    expect(t.agent().sent('session/prompt')).toHaveLength(2)
  })

  /** The write-and-run turn with agy's commands report moved before its session/new answer, while no run holds the session. */
  function commandsBeforeSessionNew() {
    const isCommands = (m: Json) => ((m['params'] as Json | undefined)?.['update'] as Json | undefined)?.['sessionUpdate'] === 'available_commands_update'
    const fixture = loadAcpFixture(WRITE_AND_RUN)
    const [recorded] = fixture.splice(fixture.findIndex(isCommands), 1)
    fixture.splice(fixture.findIndex((m) => (m['result'] as Json | undefined)?.['sessionId'] !== undefined), 0, recorded!)
    return { fixture, reported: ((recorded!['params'] as Json)['update'] as Json)['availableCommands'] as Json[] }
  }

  it("commands are the session's last available_commands_update, one that arrives before session/new answers included", async () => {
    const report = (sessionId: string, availableCommands: unknown[]) => ({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands } },
    })
    const { fixture, reported } = commandsBeforeSessionNew()
    const t = setup(fixture)
    expect(await t.adapter.commands('run-1')).toBeNull()

    await t.adapter.start(cfg({ permissionProfile: 'full' }), msg('write it'))
    const early = await t.adapter.commands('run-1')
    expect(early).toHaveLength(reported.length)
    expect(early).toContainEqual({ name: 'goal', description: 'Run until the specified goal is completely finished.' })
    expect(early).toContainEqual({ name: 'compact', description: 'Compact the conversation now (summarize history to free up the context window).' })

    // A later report replaces it; an entry with no description gets an empty one, one with no name is dropped.
    t.agent().emitLine(report(SESSION, [{ name: 'probe-beta', description: 'Beta skill' }, { name: 'bare' }, { description: 'nameless' }]))
    await vi.waitFor(async () =>
      expect(await t.adapter.commands('run-1')).toEqual([
        { name: 'probe-beta', description: 'Beta skill' },
        { name: 'bare', description: '' },
      ]),
    )
    // Another session's report is kept apart: once one of this session's written after it is read, it was read too.
    t.agent().emitLine(report('someone-else', [{ name: 'other', description: 'x' }]))
    t.agent().emitLine(report(SESSION, [{ name: 'probe-beta', description: 'Beta skill' }, { name: 'bare' }, { name: 'marker' }]))
    await vi.waitFor(async () => expect((await t.adapter.commands('run-1'))?.map((c) => c.name)).toContain('marker'))
    expect(await t.adapter.commands('run-1')).toEqual([
      { name: 'probe-beta', description: 'Beta skill' },
      { name: 'bare', description: '' },
      { name: 'marker', description: '' },
    ])

    await t.adapter.stop('run-1')
    expect(await t.adapter.commands('run-1')).toBeNull()
  })

  it('a start that fails after agy reported its commands keeps none of them', async () => {
    const { adapter } = setup(commandsBeforeSessionNew().fixture)
    await expect(adapter.start(cfg({ model: 'gemini-4-carbon' }), msg('hi'))).rejects.toThrow(/not available on this account/)
    const conns = Object.values((adapter as unknown as { conns: Record<string, { commands: Map<string, unknown> }> }).conns)
    expect(conns).toHaveLength(1)
    expect([...conns[0]!.commands.keys()]).toEqual([])
  })

  it('commands is null with no live session', async () => {
    const { adapter, agent, types, waitFor } = setup(WRITE_AND_RUN)
    expect(await adapter.commands('run-1')).toBeNull()
    await adapter.start(cfg({ permissionProfile: 'full' }), msg('write it'))
    await waitFor(() => types().includes('turn.completed'))
    expect(await adapter.commands('run-1')).not.toBeNull()
    // The child died: its sessions, and their commands, are gone.
    agent().die(0)
    await waitFor(() => (adapter as unknown as { sessions: Map<string, unknown> }).sessions.size === 0)
    expect(await adapter.commands('run-1')).toBeNull()
  })

  describe('a forked start', () => {
    const FORK = '7d0c5a2e-4b1f-4c8e-9a3d-2f6e8b1c0d94'
    /**
     * The recorded turn as agy runs it in a fork: session/fork answered as session/new was (agy answers both alike,
     * probed live), and every update naming the fork's session.
     */
    const forkTurn = (): Json[] => {
      const fixture = loadAcpFixture(WRITE_AND_RUN).map((m) => (m['client'] === 'session/new' ? { ...m, client: 'session/fork' } : m))
      return JSON.parse(JSON.stringify(fixture).replaceAll(SESSION, FORK)) as Json[]
    }

    it('opens with session/fork from its source, with the fork\'s own folder, MCP server, instructions and skills folder, then runs its turn there', async () => {
      const { adapter, agent, of, types, waitFor } = setup(forkTurn(), {}, undefined, {
        sessionToolsInstructions: () => sessionToolsInstructions(capabilityBindings),
      })
      const { nativeRef } = await adapter.start(cfg({ runId: 'run-9', forkFrom: SESSION, effort: 'high', permissionProfile: 'full', sessionTools: true }), msg('go on from here'))
      expect(nativeRef).toBe(FORK)
      expect(of('run.started')).toEqual([{ type: 'run.started', nativeRef: FORK }])
      expect(agent().sent('session/new')).toHaveLength(0)
      expect(agent().sent('session/fork').map((m) => m['params'])).toEqual([
        {
          sessionId: SESSION,
          cwd: WS,
          mcpServers: [orbitServer('run-9')],
          _meta: appendedDiscovery,
          additionalDirectories: [skillsFor(WS)],
        },
      ])
      // Configured as a new session is, before its first prompt, and only the fork: the source is never written.
      expect(configCalls(agent())).toEqual([['model', 'gemini-4-hydrogen'], ['thought_level', 'high'], ['mode', 'default']])
      await waitFor(() => types().includes('turn.completed'))
      const toSessions = agent()
        .received.filter((m) => m['method'] !== 'session/fork')
        .map((m) => (m['params'] as Json | undefined)?.['sessionId'])
        .filter((id) => id !== undefined)
      expect(toSessions.length).toBeGreaterThan(0)
      expect(new Set(toSessions)).toEqual(new Set([FORK]))
      expect(agent().sent('session/resume')).toHaveLength(0)
      expect(((agent().sent('session/prompt')[0]!['params'] as Json)['prompt'] as Json[])).toEqual([{ type: 'text', text: 'go on from here' }])
      expect(of('run.failed')).toEqual([])
    })

    const answersFork = (a: FakeAcpAgent) => a.handlers.set('session/fork', () => ({ sessionId: FORK, configOptions: fixtureConfigOptions(loadAcpFixture(WRITE_AND_RUN)) }))

    it("forks a source live in the same child only once its stopped turn has ended, and the fork's turn is the fork run's alone", async () => {
      const { adapter, agent, events, of, waitFor } = setup(WRITE_AND_RUN, {}, answersFork)
      await adapter.start(cfg(), msg('write it'))
      await waitFor(() => of('request.opened').length === 1)
      agent().holdCancel = true
      await adapter.interrupt('run-1')
      const forked = adapter.start(cfg({ runId: 'run-2', forkFrom: SESSION }), msg('go on'))
      await new Promise((r) => setTimeout(r, 30))
      expect(agent().sent('session/fork')).toHaveLength(0)
      agent().releaseCancel()
      expect((await forked).nativeRef).toBe(FORK)
      expect((agent().sent('session/fork')[0]!['params'] as Json)['sessionId']).toBe(SESSION)
      const forkPrompt = agent().sent('session/prompt').at(-1)!
      expect((forkPrompt['params'] as Json)['sessionId']).toBe(FORK)
      // The fork's updates and its end reach its own run, never the source's.
      agent().emitLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: FORK, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FORKED' } } } })
      agent().emitLine({ jsonrpc: '2.0', id: forkPrompt['id'], result: { stopReason: 'end_turn' } })
      await waitFor(() => events.some((x) => x.runId === 'run-2' && x.e.type === 'turn.completed'))
      const textOf = (runId: string) => events.flatMap((x) => (x.runId === runId && x.e.type === 'message' ? [x.e.text] : [])).join('')
      expect(textOf('run-2')).toBe('FORKED')
      expect(textOf('run-1')).not.toContain('FORKED')
    })

    it('refuses to fork a source whose stopped turn agy never ends, sending nothing', async () => {
      const { adapter, agent, of, waitFor } = setup(WRITE_AND_RUN, {}, (a) => {
        a.holdCancel = true
        answersFork(a)
      }, { drainTimeoutMs: 50 })
      await adapter.start(cfg(), msg('write it'))
      await waitFor(() => of('request.opened').length === 1)
      await adapter.interrupt('run-1')
      await expect(adapter.start(cfg({ runId: 'run-2', forkFrom: SESSION }), msg('go on'))).rejects.toThrow(
        'agy has not ended the stopped turn of the session being forked yet; fork again in a moment',
      )
      expect(agent().sent('session/fork')).toHaveLength(0)
    })

    it('a fork agy refuses fails the start: no session opens and nothing is prompted', async () => {
      const { adapter, agent, types } = setup(forkTurn(), {}, (a) => a.handlers.set('session/fork', () => new Reject(`Session not found: ${SESSION}`, -32002)))
      await expect(adapter.start(cfg({ forkFrom: SESSION }), msg('hi'))).rejects.toThrow(`Session not found: ${SESSION}`)
      expect(agent().sent('session/prompt')).toHaveLength(0)
      expect(agent().sent('session/set_config_option')).toHaveLength(0)
      expect(types()).not.toContain('run.started')
      expect(await adapter.commands('run-1')).toBeNull()
    })
  })

  describe('tool-less sessions', () => {
    const home = () => tempDir('orbit-gemini-toolless-')
    const updateOf = (m: Json) => (m['params'] as Json | undefined)?.['update'] as Json | undefined
    const isCommands = (m: Json) => updateOf(m)?.['sessionUpdate'] === 'available_commands_update'
    const isSessionNew = (m: Json) => (m['result'] as Json | undefined)?.['sessionId'] !== undefined
    /**
     * The recorded write-and-run turn as the tool-less agent runs it: its session reports `commands` (that agent's by
     * default; null for no report) right after session/new, before any prompt, as agy does.
     */
    const toolless = (commands: readonly string[] | null = TOOLLESS_AGENT_COMMANDS) => {
      const fixture = loadAcpFixture(WRITE_AND_RUN)
      const [recorded] = fixture.splice(fixture.findIndex(isCommands), 1)
      if (commands) {
        const update = { ...updateOf(recorded!)!, availableCommands: commands.map((name) => ({ name })) }
        fixture.splice(fixture.findIndex(isSessionNew) + 1, 0, { ...recorded!, params: { ...(recorded!['params'] as Json), update } })
      }
      return fixture
    }
    /** That turn without its tool_call and tool_call_update updates: only its permission requests ask about tools. */
    const asksOnly = () => toolless().filter((m) => !['tool_call', 'tool_call_update'].includes(updateOf(m)?.['sessionUpdate'] as string))
    const commandsReport = (sessionId: string, commands: readonly string[]) => ({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: commands.map((name) => ({ name })) } },
    })
    /**
     * agy answering session/resume, then reporting the resumed session's commands (`commands`, that agent's by default),
     * in that order, as it does in a fresh child or the same one (probed live, agy 1.5.22). `report` instead hands over
     * the report to send.
     */
    const resumeReports =
      (commands: readonly string[] = TOOLLESS_AGENT_COMMANDS, report?: (send: () => void) => void) =>
      (a: FakeAcpAgent) => {
        const resume = a.handlers.get('session/resume')!
        a.handlers.set('session/resume', (p, id) => {
          const send = () => a.emitLine(commandsReport(p['sessionId'] as string, commands))
          if (report) report(send)
          else setImmediate(send)
          return resume(p, id)
        })
      }

    it('start on their own agy child, run as the tool-less agent Orbit writes into that child\'s folder', async () => {
      const toollessHome = home()
      const t = setup(toolless(), {}, resumeReports(), { toollessHome })
      await t.adapter.start(cfg({ runId: 'tools' }), msg('write it'))
      await t.adapter.start(cfg({ runId: 'none', tools: 'none' }), msg('hi'))
      expect(t.spawned).toEqual([
        { bin: '/fake/agy', args: AGY_ACP_ARGS },
        { bin: '/fake/agy', args: [...AGY_ACP_ARGS, '--agent', TOOLLESS_AGENT], cwd: toollessHome },
      ])
      const agentFile = readFileSync(agentPath(toollessHome, TOOLLESS_AGENT), 'utf8')
      expect(agentFile).toMatch(new RegExp(`^---\\nname: ${TOOLLESS_AGENT}\\n`))
      for (const line of ['tools: []', 'excludeDefaultComponents: true', 'inheritMcp: false', 'inheritCustomizations: false', 'mainAgent: true']) {
        expect(agentFile.split('\n')).toContain(line)
      }
      // No MCP servers, and agy's ask-first mode, on the tool-less session too.
      expect(t.agents[1]!.sent('session/new')[0]!['params']).toEqual({ cwd: WS, mcpServers: [] })
      expect(configCalls(t.agents[1]!)).toEqual([['model', 'gemini-4-hydrogen'], ['mode', 'default']])
      // A second tool-less run shares that child.
      await t.adapter.resume({ ...cfg({ runId: 'none-2', tools: 'none' }), nativeRef: SESSION })
      expect(t.agents).toHaveLength(2)
      expect(t.agents[1]!.sent('session/resume')).toHaveLength(1)
    })

    // Asked for the session tools too: a tool-less run (the Tasks session) gets no orbit server either.
    it('a tool-less run skips skills, the MCP server and discovery guidance on start and resume', async () => {
      const instructions = vi.fn(() => sessionToolsInstructions(capabilityBindings))
      const t = setup(toolless(), {}, resumeReports(), { toollessHome: home(), sessionToolsInstructions: instructions })
      await t.adapter.start(cfg({ runId: 'none', tools: 'none', sessionTools: true }), msg('hi'))
      await t.adapter.resume({ ...cfg({ runId: 'none-2', tools: 'none', sessionTools: true }), nativeRef: SESSION })
      expect(t.agent().sent('session/new')[0]!['params']).toEqual({ cwd: WS, mcpServers: [] })
      expect(t.agent().sent('session/resume')[0]!['params']).toEqual({ sessionId: SESSION, cwd: WS, mcpServers: [] })
      expect(t.agent().sent('session/prompt')).toHaveLength(1)
      expect(t.injected).toEqual([])
      expect(instructions).not.toHaveBeenCalled()
    })

    it("a resume of a session already live in the child is judged on its own report, not the earlier one", async () => {
      // agy's report for the resume is held back, never sent.
      const reports: Array<() => void> = []
      const t = setup(toolless(), {}, resumeReports(TOOLLESS_AGENT_COMMANDS, (send) => void reports.push(send)), { toollessHome: home(), agentCheckMs: 50 })
      await t.adapter.start(cfg({ runId: 'none', tools: 'none' }), msg('hi'))
      const prompts = t.agent().sent('session/prompt').length
      // The earlier report from session/new does not count for the resume.
      await expect(t.adapter.resume({ ...cfg({ runId: 'none-2', tools: 'none' }), nativeRef: SESSION })).rejects.toThrow(/unconfirmed/)
      expect(reports).toHaveLength(1)
      expect(t.agent().sent('session/prompt')).toHaveLength(prompts)
    })

    it('a live tool-less session with no guard is never sent to', async () => {
      const t = setup(toolless(), {}, undefined, { toollessHome: home() })
      await t.adapter.start(cfg({ runId: 'none', tools: 'none' }), msg('hi'))
      const prompts = t.agent().sent('session/prompt').length
      // As if its guard were lost: the send fails closed instead of going out unchecked.
      ;for (const c of Object.values((t.adapter as unknown as { conns: Record<string, { guards: Map<string, unknown> }> }).conns)) c.guards.clear()
      await expect(t.adapter.send('none', msg('again'))).rejects.toThrow(/no confirmed/)
      expect(t.agent().sent('session/prompt')).toHaveLength(prompts)
    })

    it('a resumed tool-less session goes to the tool-less child', async () => {
      const t = setup(toolless(), {}, resumeReports(), { toollessHome: home() })
      await t.adapter.resume({ ...cfg({ tools: 'none' }), nativeRef: SESSION })
      expect(t.spawned.map((s) => s.args)).toEqual([[...AGY_ACP_ARGS, '--agent', TOOLLESS_AGENT]])
      expect(t.agent().sent('session/resume')[0]!['params']).toEqual({ sessionId: SESSION, cwd: WS, mcpServers: [] })
    })

    it("a resumed tool-less session is neither configured nor sent to until agy reports the session's commands", async () => {
      let report!: () => void
      const t = setup(toolless(), {}, resumeReports(TOOLLESS_AGENT_COMMANDS, (send) => (report = send)), { toollessHome: home() })
      let resumed = false
      const resume = t.adapter.resume({ ...cfg({ tools: 'none' }), nativeRef: SESSION }).then(() => (resumed = true))
      await t.waitFor(() => t.agent().sent('session/resume').length === 1)
      await new Promise((r) => setTimeout(r, 50))
      expect(resumed).toBe(false)
      expect(t.agent().sent('session/set_config_option')).toHaveLength(0)
      // Not live yet: a message has no session to go to.
      await expect(t.adapter.send('run-1', msg('early'))).rejects.toThrow(/No live Gemini session/)
      expect(t.agent().sent('session/prompt')).toHaveLength(0)
      report()
      await resume
      expect(configCalls(t.agent())).toEqual([['model', 'gemini-4-hydrogen'], ['mode', 'default']])
      await t.adapter.send('run-1', msg('hi'))
      expect(t.agent().sent('session/prompt')).toHaveLength(1)
    })

    it('a resumed tool-less session that reports no commands within the deadline fails its resume, and no prompt is sent', async () => {
      const t = setup(toolless(), {}, undefined, { toollessHome: home(), agentCheckMs: 50 })
      await expect(t.adapter.resume({ ...cfg({ tools: 'none' }), nativeRef: SESSION })).rejects.toThrow(
        new RegExp(`did not report the commands of Gemini's tool-less session within 50ms, so its ${TOOLLESS_AGENT} agent is unconfirmed`),
      )
      expect(t.agent().sent('session/set_config_option')).toHaveLength(0)
      await expect(t.adapter.send('run-1', msg('again'))).rejects.toThrow(/No live Gemini session/)
      expect(t.agent().sent('session/prompt')).toHaveLength(0)
    })

    it("a resumed tool-less session offering a command beyond the tool-less agent's fails its resume, and no prompt is sent", async () => {
      const t = setup(toolless(), {}, resumeReports(['plan', 'browser']), { toollessHome: home() })
      await expect(t.adapter.resume({ ...cfg({ tools: 'none' }), nativeRef: SESSION })).rejects.toThrow(
        new RegExp(`tool-less session offers /browser, so agy is not running the ${TOOLLESS_AGENT} agent`),
      )
      expect(t.agent().sent('session/set_config_option')).toHaveLength(0)
      await expect(t.adapter.send('run-1', msg('again'))).rejects.toThrow(/No live Gemini session/)
      expect(t.agent().sent('session/prompt')).toHaveLength(0)
      expect(t.types()).toEqual([])
    })

    it('a start that fails its agent check leaves no guard behind: a later resume of that session is judged on its own report', async () => {
      const t = setup(toolless(['plan', 'browser']), {}, resumeReports(), { toollessHome: home() })
      await expect(t.adapter.start(cfg({ tools: 'none' }), msg('hi'))).rejects.toThrow(/tool-less session offers \/browser/)
      // The same child, the same session, now reporting the tool-less agent's commands.
      await t.adapter.resume({ ...cfg({ tools: 'none' }), nativeRef: SESSION })
      expect(t.agents).toHaveLength(1)
      await t.adapter.send('run-1', msg('hi'))
      expect(t.agent().sent('session/prompt')).toHaveLength(1)
    })

    it('an idle tool-less session reported wider twice fails its run once', async () => {
      const t = setup(asksOnly(), {}, undefined, { toollessHome: home() })
      await t.adapter.start(cfg({ tools: 'none' }), msg('hi'))
      await t.waitFor(() => t.types().includes('turn.completed'))
      t.agent().emitLine(commandsReport(SESSION, ['plan', 'browser']))
      t.agent().emitLine(commandsReport(SESSION, ['plan', 'browser', 'goal']))
      await t.waitFor(() => t.types().includes('run.failed'))
      await new Promise((r) => setTimeout(r, 30))
      expect(t.of('run.failed')).toHaveLength(1)
      expect(t.of('run.failed')[0]!.message).toMatch(/tool-less session offers \/browser/)
      await expect(t.adapter.send('run-1', msg('again'))).rejects.toThrow(/tool-less session offers \/browser/)
    })

    it('deny every permission request in-band, even under full, and never open a card', async () => {
      for (const permissionProfile of ['full', 'auto'] as const) {
        const t = setup(asksOnly(), {}, undefined, { toollessHome: home() })
        await t.adapter.start(cfg({ tools: 'none', permissionProfile }), msg('write it'))
        await t.waitFor(() => t.types().includes('turn.completed'))
        const denied = { outcome: { outcome: 'selected', optionId: 'deny' } }
        expect(t.agent().responsesTo('1').map((r) => r['result'])).toEqual([denied])
        expect(t.agent().responsesTo('2').map((r) => r['result'])).toEqual([denied])
        expect(t.types()).not.toContain('request.opened')
        expect(t.types()).not.toContain('run.failed')
      }
    })

    it('a permission request offering no deny option is answered cancelled', async () => {
      const fixture = asksOnly()
      for (const m of fixture) {
        if (m['method'] === GEMINI_PERMISSION_METHOD) (m['params'] as Json)['options'] = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
      }
      const t = setup(fixture, {}, undefined, { toollessHome: home() })
      await t.adapter.start(cfg({ tools: 'none', permissionProfile: 'full' }), msg('write it'))
      await t.waitFor(() => t.types().includes('turn.completed'))
      expect(t.agent().responsesTo('1').map((r) => r['result'])).toEqual([{ outcome: { outcome: 'cancelled' } }])
    })

    it('a tool call stops the turn and fails the run, with nothing it said kept', async () => {
      const t = setup(toolless(), {}, undefined, { toollessHome: home() })
      await t.adapter.start(cfg({ tools: 'none' }), msg('write it'))
      await t.waitFor(() => t.types().includes('run.failed'))
      expect(t.of('run.failed')[0]!.message).toMatch(/Gemini called write_file in a tool-less session/)
      expect(t.agent().sent('session/cancel')).toHaveLength(1)
      expect(t.types()).not.toContain('tool.started')
      expect(t.types()).not.toContain('message')
      expect(t.types()).not.toContain('turn.completed')
    })

    it("sends no prompt until agy reports the session's commands", async () => {
      // The replay holds right after session/new's answer, before the commands report.
      const t = setup(toolless(), { holdAfter: isSessionNew }, undefined, { toollessHome: home() })
      let started = false
      const start = t.adapter.start(cfg({ tools: 'none' }), msg('hi')).then(() => (started = true))
      await t.waitFor(() => t.agent().sent('session/new').length === 1)
      await new Promise((r) => setTimeout(r, 50))
      expect(started).toBe(false)
      expect(t.agent().sent('session/set_config_option')).toHaveLength(0)
      expect(t.agent().sent('session/prompt')).toHaveLength(0)
      expect(t.types()).toEqual([])
      t.agent().release()
      await start
      expect(t.agent().sent('session/prompt')).toHaveLength(1)
      await t.waitFor(() => t.types().includes('run.failed'))
      // The run then fails on the recorded turn's write_file, not on its commands.
      expect(t.of('run.failed')[0]!.message).toMatch(/Gemini called write_file in a tool-less session/)
    })

    it('a session that reports no commands within the deadline fails its start, and no prompt is sent', async () => {
      const t = setup(toolless(null), {}, undefined, { toollessHome: home(), agentCheckMs: 50 })
      await expect(t.adapter.start(cfg({ tools: 'none' }), msg('hi'))).rejects.toThrow(
        new RegExp(`did not report the commands of Gemini's tool-less session within 50ms, so its ${TOOLLESS_AGENT} agent is unconfirmed`),
      )
      expect(t.agent().sent('session/new')).toHaveLength(1)
      expect(t.agent().sent('session/set_config_option')).toHaveLength(0)
      expect(t.agent().sent('session/prompt')).toHaveLength(0)
      // It failed before the run started: no session is left to send to.
      expect(t.types()).toEqual([])
      await expect(t.adapter.send('run-1', msg('again'))).rejects.toThrow(/No live Gemini session/)
      expect(t.agent().sent('session/prompt')).toHaveLength(0)
    })

    it('the child dying while a start waits on its commands fails the start at once, with why it died', async () => {
      const t = setup(toolless(null), {}, undefined, { toollessHome: home(), agentCheckMs: 60_000 })
      const start = t.adapter.start(cfg({ tools: 'none' }), msg('hi'))
      await t.waitFor(() => t.agent().sent('session/new').length === 1)
      t.agent().die(1, ['boom'])
      await expect(start).rejects.toThrow(/agy acp exited \(code 1\)[\s\S]*boom/)
      expect(t.agent().sent('session/set_config_option')).toHaveLength(0)
      expect(t.agent().sent('session/prompt')).toHaveLength(0)
    })

    it('accepts the exact compact command set and still stops the first tool call', async () => {
      const t = setup(toolless(['compact', 'plan', 'learn', 'usage']), {}, undefined, { toollessHome: home() })
      await t.adapter.start(cfg({ tools: 'none' }), msg('write it'))
      await t.waitFor(() => t.types().includes('run.failed'))
      expect(t.of('run.failed')[0]!.message).toMatch(/Gemini called .* in a tool-less session/)
      expect(t.types()).not.toContain('tool.started')
    })

    it.each([['compact'], ['compact', 'plan', 'learn', 'usage', 'browser']].map(commands => ({ commands })))(
      'refuses a different command report containing compact ($commands)', async ({ commands }) => {
        const t = setup(toolless(commands), {}, undefined, { toollessHome: home() })
        await expect(t.adapter.start(cfg({ tools: 'none' }), msg('hi'))).rejects.toThrow(/tool-less session offers/)
        expect(t.agent().sent('session/prompt')).toHaveLength(0)
      },
    )

    it("a session whose first report offers a command beyond the tool-less agent's fails its start, and no prompt is sent", async () => {
      const t = setup(toolless(['plan', 'browser']), {}, undefined, { toollessHome: home() })
      await expect(t.adapter.start(cfg({ tools: 'none' }), msg('hi'))).rejects.toThrow(
        new RegExp(`tool-less session offers /browser, so agy is not running the ${TOOLLESS_AGENT} agent`),
      )
      expect(t.agent().sent('session/set_config_option')).toHaveLength(0)
      expect(t.agent().sent('session/prompt')).toHaveLength(0)
      expect(t.types()).toEqual([])
      await expect(t.adapter.send('run-1', msg('again'))).rejects.toThrow(/No live Gemini session/)
    })

    it('a tool_call_update with no tool_call before it stops the turn and fails the run too', async () => {
      const t = setup(toolless().filter((m) => updateOf(m)?.['sessionUpdate'] !== 'tool_call'), {}, undefined, { toollessHome: home() })
      await t.adapter.start(cfg({ tools: 'none' }), msg('write it'))
      await t.waitFor(() => t.types().includes('run.failed'))
      expect(t.of('run.failed')).toHaveLength(1)
      expect(t.of('run.failed')[0]!.message).toMatch(/Gemini called write_file in a tool-less session/)
      expect(t.agent().sent('session/cancel')).toHaveLength(1)
      expect(t.types()).not.toContain('tool.started')
      expect(t.types()).not.toContain('request.opened')
      expect(t.types()).not.toContain('message')
      expect(t.types()).not.toContain('turn.completed')
    })

    it("a session offering a command beyond the tool-less agent's fails before its prompt is sent", async () => {
      const t = setup(
        toolless(),
        {},
        (a) =>
          // agy reports the commands while Orbit configures the session, before any prompt.
          a.handlers.set('session/set_config_option', () => {
            a.emitLine(commandsReport(SESSION, ['plan', 'browser']))
            return { configOptions: fixtureConfigOptions(loadAcpFixture(WRITE_AND_RUN)) }
          }),
        { toollessHome: home() },
      )
      await expect(t.adapter.start(cfg({ tools: 'none' }), msg('hi'))).rejects.toThrow(
        new RegExp(`tool-less session offers /browser, so agy is not running the ${TOOLLESS_AGENT} agent`),
      )
      expect(t.agent().sent('session/prompt')).toHaveLength(0)
      // Later messages in that session are refused too.
      await expect(t.adapter.send('run-1', msg('again'))).rejects.toThrow(/tool-less session offers \/browser/)
      expect(t.agent().sent('session/prompt')).toHaveLength(0)
    })

    it("a command beyond the tool-less agent's offered mid-turn stops the turn and fails the run", async () => {
      // The tool-less agent's commands at session/new, then the recording's own report as agy's default agent ran it:
      // /goal and the rest, once the turn is under way.
      const fixture = toolless()
      fixture.splice(fixture.findIndex((m) => m['client'] === 'session/prompt') + 1, 0, loadAcpFixture(WRITE_AND_RUN).find(isCommands)!)
      const t = setup(fixture, {}, undefined, { toollessHome: home() })
      await t.adapter.start(cfg({ tools: 'none' }), msg('write it'))
      await t.waitFor(() => t.types().includes('run.failed'))
      expect(t.of('run.failed')).toHaveLength(1)
      expect(t.of('run.failed')[0]!.message).toMatch(/tool-less session offers \/\S+, so agy is not running/)
      expect(t.agent().sent('session/cancel')).toHaveLength(1)
      expect(t.types()).not.toContain('tool.started')
      expect(t.types()).not.toContain('message')
      expect(t.types()).not.toContain('turn.completed')
    })

    it('the tool-less child dying fails only its own runs; the other child lives on', async () => {
      // The tool-less child (spawned first) holds its turn open; the tool-using one runs to its first card.
      const t = setup(toolless(), { holdAfter: (m) => m['method'] === 'session/update' }, undefined, { toollessHome: home() })
      await t.adapter.start(cfg({ runId: 'none', tools: 'none' }), msg('hi'))
      await t.adapter.start(cfg({ runId: 'tools' }), msg('write it'))
      await t.waitFor(() => t.types().includes('request.opened'))
      t.agents[0]!.die(1, ['boom'])
      await t.waitFor(() => t.events.some((x) => x.runId === 'none' && x.e.type === 'run.failed'))
      const failed = t.events.filter((x) => x.e.type === 'run.failed')
      expect(failed.map((x) => x.runId)).toEqual(['none'])
      expect((failed[0]!.e as { message: string }).message).toMatch(/agy acp exited \(code 1\)[\s\S]*boom/)
      expect(t.agents[1]!.killed).toBe(false)
      // The tool-using run's card still answers on its own child.
      const card = t.of('request.opened')[0]!
      await t.adapter.answer('tools', card.providerRequestId, { kind: 'approval', decision: 'decline' })
      expect(t.agents[1]!.responsesTo('1')).toHaveLength(1)
    })

    it('the tool-less child dying fails its idle runs too, so Tasks resumes the session in a fresh child', async () => {
      const t = setup(asksOnly(), {}, resumeReports(), { toollessHome: home() })
      await t.adapter.start(cfg({ runId: 'none', tools: 'none' }), msg('hi'))
      await t.waitFor(() => t.types().includes('turn.completed'))
      t.agent().die(0)
      await t.waitFor(() => t.types().includes('run.failed'))
      expect(t.of('run.failed')).toHaveLength(1)
      expect(t.of('run.failed')[0]!.message).toMatch(/agy acp exited \(code 0\)/)
      await expect(t.adapter.send('none', msg('again'))).rejects.toThrow(/No live Gemini session/)
      await t.adapter.resume({ ...cfg({ runId: 'none', tools: 'none' }), nativeRef: SESSION })
      expect(t.agents).toHaveLength(2)
      expect(t.agents[1]!.sent('session/resume')).toHaveLength(1)
    })

    it('dispose kills both children', async () => {
      const t = setup(toolless(), {}, undefined, { toollessHome: home() })
      await t.adapter.start(cfg({ runId: 'tools' }), msg('write it'))
      await t.adapter.start(cfg({ runId: 'none', tools: 'none' }), msg('hi'))
      t.adapter.dispose()
      expect(t.agents.map((a) => a.killed)).toEqual([true, true])
    })
  })

  it('readHistory delegates to the record reader', async () => {
    const history = { turns: [], lastActivityAt: null, precision: 's' as const }
    const adapter = new GeminiAdapter({ injectSkills: async () => ({ dir: '/orbit-test/no-skills', skills: [] }), readHistory: async (ref) => (ref === SESSION ? history : null) })
    await expect(adapter.readHistory(SESSION)).resolves.toBe(history)
    await expect(adapter.readHistory('other')).resolves.toBeNull()
  })

  it('resolves agy from ORBIT_GEMINI_BIN, else Orbit’s PATH, else says it is not installed', async () => {
    const bin = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-agy-')))
    writeFileSync(join(bin, 'agy'), '#!/bin/sh\n', { mode: 0o755 })
    vi.stubEnv('PATH', `/nonexistent/orbit-bin:${bin}`)
    try {
      await expect(resolveGeminiBin({ ORBIT_GEMINI_BIN: '/bin/sh' })).resolves.toBe('/bin/sh')
      await expect(resolveGeminiBin({})).resolves.toBe(join(bin, 'agy'))
      await expect(resolveGeminiBin({ ORBIT_GEMINI_BIN: '/nonexistent/agy' })).rejects.toThrow(/Antigravity CLI not found at \/nonexistent\/agy/)
      // An adapter whose env sets its own PATH (a stub first) starts agy with that PATH, so finds it there.
      const stub = join(bin, 'stub')
      mkdirSync(stub)
      writeFileSync(join(stub, 'agy'), '#!/bin/sh\n', { mode: 0o755 })
      await expect(resolveGeminiBin({ PATH: `${stub}:${bin}` })).resolves.toBe(join(stub, 'agy'))
      vi.stubEnv('PATH', '/nonexistent/orbit-bin')
      await expect(resolveGeminiBin({})).rejects.toThrow(/Antigravity CLI not installed/)
    } finally {
      vi.unstubAllEnvs()
      rmSync(bin, { recursive: true, force: true })
    }
  })
})

describe('Orbit\'s session tools', () => {
  it('a run with tools gets the orbit MCP server for its own run, and its instructions, on session/new and on session/resume', async () => {
    const { adapter, agent } = setup(WRITE_AND_RUN)
    await adapter.start(cfg({ runId: 'run-7', sessionTools: true }), msg('hi'))
    expect(agent().sent('session/new')[0]!['params']).toEqual({ cwd: WS, mcpServers: [orbitServer('run-7')], _meta: appended, additionalDirectories: [skillsFor(WS)] })
    await adapter.resume({ ...cfg({ runId: 'run-8', sessionTools: true }), nativeRef: SESSION })
    expect(agent().sent('session/resume')[0]!['params']).toEqual({
      sessionId: SESSION,
      cwd: WS,
      mcpServers: [orbitServer('run-8')],
      _meta: appended,
      additionalDirectories: [skillsFor(WS)],
    })
  })

  it('appends discovery guidance on start and resume when the run gets the bound MCP tool', async () => {
    const server = new SessionToolsServer({ version: '0.0.0-test' })
    await server.open()
    try {
      expect(server.listening).toBe(true)
      expect(server.instructions()).toBe(INSTRUCTIONS)
      server.bind(capabilityBindings)
      const { adapter, agent } = setup(WRITE_AND_RUN, {}, undefined, { sessionToolsInstructions: () => server.instructions() })
      await adapter.start(cfg({ runId: 'run-7', sessionTools: true }), msg('hi'))
      expect(agent().sent('session/new')[0]!['params']).toMatchObject({
        mcpServers: [orbitServer('run-7')],
        _meta: appendedDiscovery,
      })
      await adapter.resume({ ...cfg({ runId: 'run-8', sessionTools: true }), nativeRef: SESSION })
      expect(agent().sent('session/resume')[0]!['params']).toMatchObject({
        sessionId: SESSION,
        mcpServers: [orbitServer('run-8')],
        _meta: appendedDiscovery,
      })
      await adapter.resume({ ...cfg({ runId: 'run-9' }), nativeRef: SESSION })
      expect(agent().sent('session/resume')[1]!['params']).toEqual({
        sessionId: SESSION, cwd: WS, mcpServers: [], additionalDirectories: [skillsFor(WS)],
      })
    } finally {
      server.close()
    }
  })

  it('a session made with the tools and resumed without them gets neither on resume (its instructions say to skip absent tools)', async () => {
    const { adapter, agent } = setup(WRITE_AND_RUN)
    await adapter.start(cfg({ runId: 'run-7', sessionTools: true }), msg('hi'))
    await adapter.resume({ ...cfg({ runId: 'run-8' }), nativeRef: SESSION })
    expect(agent().sent('session/resume')[0]!['params']).toEqual({ sessionId: SESSION, cwd: WS, mcpServers: [], additionalDirectories: [skillsFor(WS)] })
    expect(INSTRUCTIONS).toMatch(/Skip any step here that calls .* when that tool is not in your tool list\.$/)
  })

  it('a run that does not ask for the session tools gets no MCP server and nothing appended to its system prompt', async () => {
    const { adapter, agent } = setup(WRITE_AND_RUN)
    await adapter.start(cfg(), msg('hi'))
    const params = agent().sent('session/new')[0]!['params'] as Json
    expect(params['mcpServers']).toEqual([])
    expect(params).not.toHaveProperty('_meta')
  })
})
