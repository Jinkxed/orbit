import { McpProgress } from '../../../src/main/providers/mcpProgress'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FILES_TOO_LARGE, type StoredAttachment } from '../../../src/shared/attachments'
import { SPEED_WAITS } from '../../../src/shared/models'
import type { BackgroundJob } from '../../../src/shared/types'
import { userMessage } from '../../../src/main/providers/claude/stream'
import { ClaudeAdapter, FAST_COOLDOWN, FAST_DECLINED, FAST_PAUSED, FOLDERS_WAIT, fastNeedsCli, JOBS_CHECK_MS, LOOP_KEPT_FOR_JOBS, LOOP_STILL_SCHEDULED, NOT_LOGGED_IN, RECENT_PID_MS, sessionScopeFor } from '../../../src/main/providers/claude/adapter'
import { STOP_LOOP_TAG } from '../../../src/main/providers/claude/stopLoop'
import { buildClaudeArgs } from '../../../src/main/providers/claude/args'
import { resolveClaudeBin } from '../../../src/main/providers/claude/binary'
import { DeliveryCancelledError, RequestGoneError, StoppedBeforeSendError } from '../../../src/main/providers/types'
import type { NormalizedEvent, RunConfig } from '../../../src/main/providers/types'
import { FakeClaude, loadClaudeFixture } from './fakeClaude'
import { noSkills } from './fakeAppServer'
import { EventHub } from '../../../src/main/providers/common'
import { msg } from '../helpers'
import { deferred } from '../../deferred'
import { CALL_LIMIT_S, sessionToolsServer } from '../../../src/main/sessionTools/launch'
import { useTempOrbitHome } from '../../processes'

useTempOrbitHome()

type Json = Record<string, unknown>

const SESSION = '11111111-2222-4333-8444-555555555555'


const cfg = (over: Partial<RunConfig> = {}): RunConfig => ({
  runId: 'run-1',
  folder: '/tmp/orbit-test-folder',
  model: 'claude-haiku-5-5',
  permissionProfile: 'auto',
  ...over,
})

function fixtureRequest(name: string): { id: string; request: Json } {
  const line = loadClaudeFixture(name).find((l) => l['type'] === 'control_request')!
  return { id: String(line['request_id']), request: line['request'] as Json }
}

interface Spawned {
  child: FakeClaude
  args: string[]
  cwd: string
}

function setup(
  /** A recorded fixture's name, or its lines. */
  fixture: string | Json[],
  opts: ConstructorParameters<typeof FakeClaude>[1] = {},
  env: NodeJS.ProcessEnv = {},
  extra: Partial<ConstructorParameters<typeof ClaudeAdapter>[0]> = {},
  /** What every child after the first replays, when not the same fixture. */
  later?: string | Json[],
) {
  const spawned: Spawned[] = []
  const adapter = new ClaudeAdapter({
    injectSkills: noSkills,
    // No background jobs unless a test gives some: the real reader would look in the machine's transcripts.
    pendingJobs: async () => [],
    ...extra,
    binPath: '/fake/claude',
    env,
    newSessionId: () => SESSION,
    spawn: (_bin, args, cwd) => {
      const lines = spawned.length > 0 && later !== undefined ? later : fixture
      const child = new FakeClaude(typeof lines === 'string' ? loadClaudeFixture(lines) : lines, spawned.length === 0 ? opts : {})
      spawned.push({ child, args, cwd })
      return child
    },
  })
  const events: { runId: string; e: NormalizedEvent }[] = []
  adapter.onEvent((runId, e) => events.push({ runId, e }))
  const types = () => events.map((x) => x.e.type).filter((t) => t !== 'heartbeat')
  const waitFor = (pred: () => boolean) => vi.waitFor(() => expect(pred()).toBe(true), { timeout: 10_000 })
  const child = () => spawned[0]!.child
  /**
   * The first message's turn has started and the fake holds its output (holdAfter). Held, not just started: the fake
   * may write more lines between the two, and a release before the hold is lost.
   */
  const heldMidTurn = () => child().received.length === 2 && types().includes('turn.started') && child().holding
  return { adapter, spawned, child, events, types, waitFor, heldMidTurn }
}

/** The --settings a normal run's child launches with: its speed, and no edit in its (test) skills folder. */
const launched = (fastMode: boolean) => ({ fastMode, permissions: { deny: ['Edit(//orbit-test/no-skills/**)'] } })

describe('buildClaudeArgs', () => {
  it('buildClaudeArgs auto profile includes stdio prompt tool and session id', () => {
    const args = buildClaudeArgs(cfg({ nativeRef: SESSION, effort: 'high' }), { resume: false }, {})
    expect(args).toEqual([
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      'claude-haiku-5-5',
      '--permission-prompts',
      'host',
      '--permission-prompt-tool',
      'stdio',
      '--permission-mode',
      'auto',
      '--thinking-display',
      'summarized',
      '--effort',
      'high',
      '--settings',
      '{"fastMode":false}',
      '--session-id',
      SESSION,
    ])
  })

  it('buildClaudeArgs turns fast mode on only for a fast run, and off explicitly otherwise', () => {
    const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf('--settings') + 1]!) as unknown
    expect(settingsOf(buildClaudeArgs(cfg({ nativeRef: SESSION, fast: true }), { resume: false }, {}))).toEqual({ fastMode: true })
    expect(settingsOf(buildClaudeArgs(cfg({ nativeRef: SESSION, fast: true }), { resume: true }, {}))).toEqual({ fastMode: true })
    // Off is said, so a fastMode saved by /fast in a terminal never makes an Orbit run fast.
    expect(settingsOf(buildClaudeArgs(cfg({ nativeRef: SESSION }), { resume: false }, {}))).toEqual({ fastMode: false })
    expect(settingsOf(buildClaudeArgs(cfg({ nativeRef: SESSION, fast: false }), { resume: true }, {}))).toEqual({ fastMode: false })
  })

  it('buildClaudeArgs full profile uses bypassPermissions', () => {
    const args = buildClaudeArgs(cfg({ permissionProfile: 'full', nativeRef: SESSION }), { resume: true }, {})
    const mode = args.indexOf('--permission-mode')
    expect(args[mode + 1]).toBe('bypassPermissions')
    expect(args).toContain('--permission-prompt-tool')
    expect(args.slice(-2)).toEqual(['--resume', SESSION])
    expect(args).not.toContain('--session-id')
    expect(args).not.toContain('--effort')
  })

  it('ORBIT_FORCE_PROMPTS uses the default permission mode for either profile', () => {
    for (const permissionProfile of ['auto', 'full'] as const) {
      const args = buildClaudeArgs(cfg({ permissionProfile, nativeRef: SESSION }), { resume: false }, { ORBIT_FORCE_PROMPTS: '1' })
      expect(args[args.indexOf('--permission-mode') + 1]).toBe('default')
    }
  })

  it('requires a session id', () => {
    expect(() => buildClaudeArgs(cfg(), { resume: true }, {})).toThrow(/session id/)
  })
})

describe('sessionScopeFor', () => {
  it('Bash pins the exact command', () => {
    expect(sessionScopeFor('Bash', { command: 'npm test' })).toEqual({ toolName: 'Bash', ruleContent: 'npm test' })
  })

  it('Bash with a wildcard or no command has no session scope', () => {
    expect(sessionScopeFor('Bash', { command: 'rm *.txt' })).toBeNull()
    expect(sessionScopeFor('Bash', { command: '  ' })).toBeNull()
    expect(sessionScopeFor('Bash', {})).toBeNull()
  })

  it('file tools pin the absolute path through an Edit rule', () => {
    for (const tool of ['Write', 'Edit', 'MultiEdit']) {
      expect(sessionScopeFor(tool, { file_path: '/tmp/x/a.txt' })).toEqual({ toolName: 'Edit', ruleContent: '//tmp/x/a.txt' })
    }
    expect(sessionScopeFor('NotebookEdit', { notebook_path: '/tmp/n.ipynb' })).toEqual({
      toolName: 'Edit',
      ruleContent: '//tmp/n.ipynb',
    })
  })

  it('file paths that are relative or contain pattern characters have no session scope', () => {
    expect(sessionScopeFor('Write', { file_path: 'a.txt' })).toBeNull()
    for (const p of ['/tmp/*.txt', '/tmp/a?.txt', '/tmp/[a].txt', '/tmp/{a,b}', '/tmp/!a', '/tmp/a\\b']) {
      expect(sessionScopeFor('Edit', { file_path: p })).toBeNull()
    }
  })

  it('WebFetch scopes to the domain of the URL', () => {
    expect(sessionScopeFor('WebFetch', { url: 'https://docs.example.com/a?b=1' })).toEqual({
      toolName: 'WebFetch',
      ruleContent: 'domain:docs.example.com',
    })
    expect(sessionScopeFor('WebFetch', { url: 'not a url' })).toBeNull()
    expect(sessionScopeFor('WebFetch', { url: 'file:///etc/passwd' })).toBeNull()
  })

  it('read-only tools are tool-wide; any other tool has no session scope', () => {
    for (const tool of ['Read', 'Glob', 'Grep', 'LS']) {
      expect(sessionScopeFor(tool, { pattern: 'x' })).toEqual({ toolName: tool })
    }
    for (const tool of ['WebSearch', 'Task', 'mcp__x__do', 'AskUserQuestion']) {
      expect(sessionScopeFor(tool, {})).toBeNull()
    }
  })
})

// The fake CLI runs in-process on setImmediate and a test finishes in well under a second alone, but a full-suite run can
// starve the event loop; waitFor allows 10s per step, so the test needs more than vitest's 5s default to use it.
describe('ClaudeAdapter', { timeout: 30_000 }, () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('a run with the session tools launches with the orbit MCP server for its own run; one without, with none', async () => {
    const on = setup('simple')
    await on.adapter.start(cfg({ runId: 'run-9', sessionTools: true }), msg('hi'))
    const args = on.spawned[0]!.args
    expect(JSON.parse(args[args.indexOf('--mcp-config') + 1]!)).toEqual({ mcpServers: { orbit: { type: 'stdio', ...sessionToolsServer('run-9', 'claude'), timeout: CALL_LIMIT_S.claude * 1000 } } })
    const off = setup('simple')
    await off.adapter.start(cfg(), msg('hi'))
    expect(off.spawned[0]!.args).not.toContain('--mcp-config')
  })

  it('result maps to final message and turn.completed', async () => {
    const { adapter, spawned, child, events, types, waitFor } = setup('simple')
    const { nativeRef } = await adapter.start(cfg({ effort: 'low' }), msg('Reply with exactly: ORBIT-CLAUDE-OK'))
    expect(nativeRef).toBe(SESSION)
    await waitFor(() => types().includes('turn.completed'))

    expect(types()).toEqual(['run.started', 'turn.started', 'message', 'turn.completed'])
    expect(events[0]).toEqual({ runId: 'run-1', e: { type: 'run.started', nativeRef: SESSION } })
    const final = events.find((x) => x.e.type === 'message')!.e
    expect(final).toEqual({ type: 'message', role: 'assistant', text: 'ORBIT-CLAUDE-OK', final: true })

    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.cwd).toBe('/tmp/orbit-test-folder')
    // The launch as the CLI gets it: its model and effort, a new session under Orbit's id, the skills folder added and
    // closed to edits.
    const args = spawned[0]!.args
    const after = (flag: string) => args[args.indexOf(flag) + 1]
    expect(args.slice(0, 2)).toEqual(['-p', '--input-format'])
    expect([after('--model'), after('--effort'), after('--permission-mode'), after('--session-id')]).toEqual(['claude-haiku-5-5', 'low', 'auto', SESSION])
    expect(after('--add-dir')).toBe('/orbit-test/no-skills')
    expect(JSON.parse(after('--settings')!)).toEqual({ fastMode: false, permissions: { deny: ['Edit(//orbit-test/no-skills/**)'] } })
    expect(args).not.toContain('--resume')
    expect(child().received[0]).toEqual({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } })
    expect(child().received[1]).toEqual({
      type: 'user',
      message: { role: 'user', content: 'Reply with exactly: ORBIT-CLAUDE-OK' },
    })
  })

  it('start with forkFrom spawns a fork of the original under a new session id, and later resumes the fork', async () => {
    const ORIGINAL = 'aaaaaaaa-0000-4000-8000-000000000001'
    const { adapter, spawned, child, types, waitFor } = setup('two-turns')
    const { nativeRef } = await adapter.start(cfg({ forkFrom: ORIGINAL }), msg('Placeholder reply'))
    expect(nativeRef).toBe(SESSION)
    expect(spawned[0]!.args.slice(-5)).toEqual(['--resume', ORIGINAL, '--fork-session', '--session-id', SESSION])
    await waitFor(() => types().includes('turn.completed'))
    // Wait for 'close' (the adapter's own listener runs first), not a fixed sleep that a loaded run outlasts.
    const closed = new Promise((r) => child().once('close', r))
    child().die(0)
    await closed
    await adapter.send('run-1', msg('Placeholder follow-up'))
    expect(spawned[1]!.args.slice(-2)).toEqual(['--resume', SESSION])
    expect(spawned[1]!.args).not.toContain('--fork-session')
  })

  it('emits run.started before the first message is written', async () => {
    const { adapter, child, events } = setup('simple')
    let usersAtRunStarted = -1
    adapter.onEvent((_r, e) => {
      if (e.type === 'run.started') usersAtRunStarted = child().userMessages.length
    })
    await adapter.start(cfg(), msg('hi'))
    expect(events[0]!.e.type).toBe('run.started')
    expect(usersAtRunStarted).toBe(0)
  })

  it("a subagent's messages are not the session's steps or answer; only the files it writes are kept, as files.written", async () => {
    const AGENT_CALL = 'toolu_agent_1'
    // The hub throttles heartbeats it sends; each call is what shows a message kept the turn live.
    const beats = vi.spyOn(EventHub.prototype, 'heartbeat')
    const sub = (content: Json[]) => ({ type: 'assistant', parent_tool_use_id: AGENT_CALL, session_id: SESSION, message: { role: 'assistant', content } })
    const { adapter, events, types, waitFor } = setup([
      { type: 'control_response', response: { subtype: 'success', request_id: 'init', response: {} } },
      { type: 'system', subtype: 'init', session_id: SESSION },
      { type: 'assistant', parent_tool_use_id: null, session_id: SESSION, message: { role: 'assistant', content: [{ type: 'tool_use', id: AGENT_CALL, name: 'Agent', input: { description: 'Survey the board code', prompt: 'look' } }] } },
      { type: 'user', parent_tool_use_id: AGENT_CALL, session_id: SESSION, message: { role: 'user', content: 'look' } },
      sub([{ type: 'tool_use', id: 'toolu_sub_read', name: 'Read', input: { file_path: '/repo/Board.tsx' } }]),
      sub([{ type: 'tool_use', id: 'toolu_sub_write', name: 'Write', input: { file_path: '/repo/notes.md', content: 'x' } }]),
      sub([{ type: 'text', text: 'SUB-REPORT' }]),
      { type: 'assistant', parent_tool_use_id: null, session_id: SESSION, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_main_bash', name: 'Bash', input: { command: 'pnpm test' } }] } },
      { type: 'result', subtype: 'success', is_error: false, result: '', session_id: SESSION },
    ])
    await adapter.start(cfg({ runId: 'run-subagent' }), msg('go'))
    await waitFor(() => types().includes('turn.completed'))

    // The session's own calls only, and the subagent's write kept for its path; its read is gone.
    expect(events.flatMap((x): unknown[] => (x.e.type === 'tool.started' ? [x.e.name] : x.e.type === 'files.written' ? [x.e] : []))).toEqual([
      'Agent',
      { type: 'files.written', paths: ['/repo/notes.md'] },
      'Bash',
    ])
    // Its text is no message, and never stands in for the turn's empty result.
    expect(events.filter((x) => x.e.type === 'message')).toEqual([])
    // Its prompt line and its three messages each keep the turn live (only the prompt line did before).
    expect(beats.mock.calls.filter(([runId]) => runId === 'run-subagent')).toHaveLength(4)
  })

  it("a forked skill run as the prompt is the session's own work: its calls and its answer are the run's", async () => {
    const forked = 'forked-command-review'
    const { adapter, events, types, waitFor } = setup([
      { type: 'control_response', response: { subtype: 'success', request_id: 'init', response: {} } },
      { type: 'system', subtype: 'init', session_id: SESSION },
      { type: 'assistant', parent_tool_use_id: forked, session_id: SESSION, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_f', name: 'Write', input: { file_path: '/repo/review.md', content: 'x' } }] } },
      { type: 'assistant', parent_tool_use_id: forked, session_id: SESSION, message: { role: 'assistant', content: [{ type: 'text', text: 'REVIEWED' }] } },
      { type: 'result', subtype: 'success', is_error: false, result: '', session_id: SESSION },
    ])
    await adapter.start(cfg(), msg('/review'))
    await waitFor(() => types().includes('turn.completed'))
    expect(events.find((x) => x.e.type === 'tool.started')?.e).toMatchObject({ name: 'Write', paths: ['/repo/review.md'] })
    expect(events.find((x) => x.e.type === 'message')?.e).toEqual({ type: 'message', role: 'assistant', text: 'REVIEWED', final: true })
  })

  it('shows only elapsed time from the active Claude MCP call and clears it at the tool result', async () => {
    const shown: unknown[] = []
    const mcpProgress = new McpProgress(id => shown.push(mcpProgress.current(id)))
    const progress = (id: string, seconds: number) => ({ type: 'tool_progress', session_id: SESSION, tool_use_id: id, elapsed_time_seconds: seconds })
    const tool = (id: string, name: string) => ({ type: 'tool_use', id, name, input: {} })
    const { adapter, types, waitFor } = setup([
      { type: 'control_response', response: { subtype: 'success', request_id: 'init', response: {} } },
      { type: 'system', subtype: 'init', session_id: SESSION },
      { type: 'assistant', message: { content: [tool('a', 'mcp__demo__scan'), tool('b', 'Bash')] } },
      progress('a', -1), progress('b', 1), progress('a', 30.3), progress('a', 30.5),
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'Private result' }] } },
      progress('a', 60),
      { type: 'result', subtype: 'success', is_error: false, result: 'Done', session_id: SESSION },
    ], {}, {}, { mcpProgress })
    await adapter.start(cfg(), msg('go'))
    await waitFor(() => types().includes('turn.completed'))
    expect(shown).toEqual([{ name: 'mcp__demo__scan', summary: '30s on tool' }, null])
    expect(types().filter(t => t === 'tool.started')).toHaveLength(2)
  })

  it("summarized thinking emits its newest section's headline as a thought; empty thinking and a subagent's thinking emit none", async () => {
    const own = (content: Json[]) => ({ type: 'assistant', parent_tool_use_id: null, session_id: SESSION, message: { role: 'assistant', content } })
    const { adapter, events, types, waitFor } = setup([
      { type: 'control_response', response: { subtype: 'success', request_id: 'init', response: {} } },
      { type: 'system', subtype: 'init', session_id: SESSION },
      // Omitted display: the block arrives with no text.
      own([{ type: 'thinking', thinking: '', signature: 'sig-0' }]),
      own([{ type: 'thinking', thinking: '**Reading the board**\nA flex row.\n\n**Checking the layout constraints**\n\nThe board row clips at 90 characters.', signature: 'sig-1' }]),
      own([{ type: 'tool_use', id: 'toolu_read', name: 'Read', input: { file_path: '/repo/Board.tsx' } }]),
      { type: 'assistant', parent_tool_use_id: 'toolu_agent', session_id: SESSION, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Subagent musing.', signature: 'sig-2' }] } },
      own([{ type: 'text', text: 'Done.' }]),
      { type: 'result', subtype: 'success', is_error: false, result: 'Done.', session_id: SESSION },
    ])
    await adapter.start(cfg(), msg('go'))
    await waitFor(() => types().includes('turn.completed'))
    // Only the headline, never the thinking itself, and before the step that followed it.
    expect(events.flatMap((x) => (['thought', 'tool.started', 'message'].includes(x.e.type) ? [x.e] : []))).toEqual([
      { type: 'thought', text: 'Checking the layout constraints' },
      expect.objectContaining({ type: 'tool.started', name: 'Read' }),
      expect.objectContaining({ type: 'message', role: 'assistant', text: 'Done.' }),
    ])
  })

  it('text held from an earlier message is stored before a thought that follows it, so the thought stays the newest', async () => {
    const own = (content: Json[]) => ({ type: 'assistant', parent_tool_use_id: null, session_id: SESSION, message: { role: 'assistant', content } })
    const { adapter, events, types, waitFor } = setup([
      { type: 'control_response', response: { subtype: 'success', request_id: 'init', response: {} } },
      { type: 'system', subtype: 'init', session_id: SESSION },
      own([{ type: 'text', text: 'Let me look at the board.' }]),
      own([{ type: 'thinking', thinking: '**Checking the layout constraints**\n\nThe board row clips.', signature: 'sig-1' }]),
      own([{ type: 'tool_use', id: 'toolu_read', name: 'Read', input: { file_path: '/repo/Board.tsx' } }]),
      { type: 'result', subtype: 'success', is_error: false, result: '', session_id: SESSION },
    ])
    await adapter.start(cfg(), msg('go'))
    await waitFor(() => types().includes('turn.completed'))
    expect(events.flatMap((x) => (['thought', 'tool.started', 'message'].includes(x.e.type) ? [x.e] : []))).toEqual([
      { type: 'message', role: 'assistant', text: 'Let me look at the board.', final: false },
      { type: 'thought', text: 'Checking the layout constraints' },
      expect.objectContaining({ type: 'tool.started', name: 'Read' }),
    ])
  })

  it('every turn emits turn.started, and the process holds the session between turns', async () => {
    const { adapter, spawned, events, types, waitFor } = setup('two-turns')
    await adapter.start(cfg(), msg('Remember PLUM. Reply OK.'))
    await waitFor(() => types().includes('turn.completed'))
    await adapter.send('run-1', msg('What word?'))
    await waitFor(() => types().filter((t) => t === 'turn.completed').length === 2)

    expect(spawned).toHaveLength(1)
    const t = types()
    expect(t.filter((x) => x === 'turn.started')).toHaveLength(2)
    expect(t[t.indexOf('turn.completed') + 1]).toBe('turn.started')
    const finals = events.filter((x) => x.e.type === 'message' && x.e.final).map((x) => (x.e as { text: string }).text)
    expect(finals).toHaveLength(2)
    expect(finals[1]).toContain('PLUM')
    // Tool calls surface as tool.started with the file path as summary.
    expect(events.some((x) => x.e.type === 'tool.started' && x.e.name === 'Write' && x.e.summary.includes('remember-plum.md'))).toBe(true)
    // The written path rides along structured, for the artifact scan.
    const written = events.find((x) => x.e.type === 'tool.started' && x.e.name === 'Write')!.e as { paths?: string[] }
    expect(written.paths).toHaveLength(1)
    expect(written.paths![0]).toContain('remember-plum.md')
  })

  it('captures a structured tracker denial on an otherwise successful turn without inspecting free text', async () => {
    const trackerRefused = vi.fn()
    const lines = loadClaudeFixture('simple').map(line => line.type !== 'result' ? line : {
      ...line, permission_denials: [{ tool_name: 'Read' }, { tool_name: 'mcp__linear__create_project', tool_input: { private: true } }],
    })
    const { adapter, waitFor, types } = setup(lines, {}, {}, { trackerRefused })
    await adapter.start(cfg(), msg('Check a synthetic project'))
    await waitFor(() => types().includes('turn.completed'))
    expect(trackerRefused.mock.calls).toEqual([['run-1', 'project creation']])
  })

  it('can_use_tool Write maps to approval', async () => {
    const { adapter, events, waitFor } = setup('approval', {}, { ORBIT_FORCE_PROMPTS: '1' })
    await adapter.start(cfg(), msg('write the file'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const { id, request } = fixtureRequest('approval')
    const opened = events.find((x) => x.e.type === 'request.opened')!
    expect(opened.runId).toBe('run-1')
    const path = (request['input'] as Json)['file_path'] as string
    // The prompt is the CLI request plus the rule "accept for session" would grant.
    expect(opened.e).toEqual({
      type: 'request.opened',
      providerRequestId: id,
      kind: 'approval',
      prompt: { ...request, sessionScope: `Edit(/${path})` },
    })
    expect((request['input'] as Json)['content']).toBe('APPROVAL-OK')
  })

  it('approval accept allows with the original input and the turn finishes', async () => {
    const { adapter, child, events, types, waitFor } = setup('approval')
    await adapter.start(cfg(), msg('write the file'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const { id, request } = fixtureRequest('approval')
    await adapter.answer('run-1', id, { kind: 'approval', decision: 'accept' })
    expect(child().controlResponses(id)).toEqual([
      {
        type: 'control_response',
        response: { subtype: 'success', request_id: id, response: { behavior: 'allow', updatedInput: request['input'] } },
      },
    ])
    expect(events.some((x) => x.e.type === 'request.closed' && x.e.providerRequestId === id)).toBe(true)
    await waitFor(() => types().includes('turn.completed'))
    expect(events.filter((x) => x.e.type === 'message').at(-1)!.e).toMatchObject({ text: 'DONE', final: true })
  })

  it('approval decline denies with the Orbit message', async () => {
    const { adapter, child, events, types, waitFor } = setup('deny')
    await adapter.start(cfg(), msg('write the file'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const { id } = fixtureRequest('deny')
    await adapter.answer('run-1', id, { kind: 'approval', decision: 'decline' })
    expect((child().controlResponses(id)[0]!['response'] as Json)['response']).toEqual({
      behavior: 'deny',
      message: 'Declined in Orbit',
    })
    await waitFor(() => types().includes('turn.completed'))
  })

  it('a released child declines its open request, so its turn ends, and is then stopped', async () => {
    const { adapter, child, events, types, waitFor } = setup('deny', {}, {}, { pendingJobs: async () => [], jobsCheckMs: 20 })
    await adapter.start(cfg(), msg('write the file'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const { id } = fixtureRequest('deny')
    adapter.releaseWhenIdle('run-1')
    await waitFor(() => child().controlResponses(id).length === 1)
    expect((child().controlResponses(id)[0]!['response'] as Json)['response']).toEqual({ behavior: 'deny', message: 'Declined in Orbit' })
    expect(events.filter((x) => x.e.type === 'request.closed')).toHaveLength(1)
    await waitFor(() => types().includes('turn.completed'))
    await waitFor(() => child().killed)
  })

  it('a terminal start cancelled while the child finishes its turn stops waiting, and the child stays Orbit’s', async () => {
    const { adapter, child, types, waitFor } = setup(
      'simple',
      { holdAfter: (m) => m['type'] === 'system' },
      {},
      { idleTimeoutMs: 60_000, pendingJobs: async () => [], jobsCheckMs: 20 },
    )
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => types().includes('turn.started') && child().holding)
    const abort = new AbortController()
    const stepping = adapter.stepAside('run-1', abort.signal)
    abort.abort(new Error('cancelled here'))
    await expect(stepping).rejects.toThrow('cancelled here')
    // Released, the child would be stopped as soon as its turn ends; kept, it waits out its idle time.
    child().release()
    await waitFor(() => types().includes('turn.completed'))
    await new Promise((r) => setTimeout(r, 200))
    expect(child().killed).toBe(false)
    await adapter.stop('run-1')
  })

  it('a cancelled terminal start leaves a release another writer asked for (a handoff) in place', async () => {
    const { adapter, child, types, waitFor } = setup(
      'simple',
      { holdAfter: (m) => m['type'] === 'system' },
      {},
      { idleTimeoutMs: 60_000, pendingJobs: async () => [], jobsCheckMs: 20 },
    )
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => types().includes('turn.started') && child().holding)
    // Open in Claude asked first: the child is to be stopped once its turn ends, whatever the terminal does.
    adapter.releaseWhenIdle('run-1')
    const abort = new AbortController()
    const stepping = adapter.stepAside('run-1', abort.signal)
    abort.abort(new Error('cancelled here'))
    await expect(stepping).rejects.toThrow('cancelled here')
    child().release()
    await waitFor(() => types().includes('turn.completed'))
    await waitFor(() => child().killed)
  })

  it('AskUserQuestion maps to question and answer includes answers', async () => {
    const { adapter, child, events, types, waitFor } = setup('question')
    await adapter.start(cfg(), msg('ask me'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const { id, request } = fixtureRequest('question')
    const opened = events.find((x) => x.e.type === 'request.opened')!.e as { kind: string; prompt: Json }
    expect(opened.kind).toBe('question')
    expect(opened.prompt['tool_name']).toBe('AskUserQuestion')
    const input = request['input'] as { questions: { question: string; options: { label: string }[] }[] }
    const q = input.questions[0]!

    await adapter.answer('run-1', id, { kind: 'question', answers: { [q.question]: q.options[1]!.label } })
    const body = (child().controlResponses(id)[0]!['response'] as Json)['response'] as Json
    expect(body['behavior']).toBe('allow')
    expect(body['updatedInput']).toEqual({ ...input, answers: { [q.question]: q.options[1]!.label } })
    await waitFor(() => types().includes('turn.completed'))
  })

  it('AskUserQuestion reaches Orbit under --permission-mode auto too', async () => {
    const { adapter, events, waitFor } = setup('question-auto')
    await adapter.start(cfg(), msg('ask me'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    expect(events.find((x) => x.e.type === 'request.opened')!.e).toMatchObject({ kind: 'question' })
  })

  it('a decision for a question request rejects without responding', async () => {
    const { adapter, child, events, waitFor } = setup('question')
    await adapter.start(cfg(), msg('ask me'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const { id } = fixtureRequest('question')
    await expect(adapter.answer('run-1', id, { kind: 'approval', decision: 'accept' })).rejects.toThrow(/needs answers/)
    expect(child().controlResponses(id)).toHaveLength(0)
  })

  it('answer writes exactly one control_response per request_id', async () => {
    const { adapter, child, events, waitFor } = setup('approval')
    await adapter.start(cfg(), msg('write the file'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const { id } = fixtureRequest('approval')
    await adapter.answer('run-1', id, { kind: 'approval', decision: 'accept' })
    await adapter.answer('run-1', id, { kind: 'approval', decision: 'decline' })
    expect(child().controlResponses(id)).toHaveLength(1)
    await expect(adapter.answer('run-1', 'not-a-request', { kind: 'approval', decision: 'accept' })).rejects.toThrow(
      /not-a-request/,
    )
  })

  it('answer dedupe is per process: a resumed process may reuse a request id', async () => {
    const { adapter, spawned, events, waitFor } = setup('approval')
    await adapter.start(cfg(), msg('write the file'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const { id, request } = fixtureRequest('approval')
    await adapter.answer('run-1', id, { kind: 'approval', decision: 'accept' })

    spawned[0]!.child.die(1, ['boom'])
    await waitFor(() => events.some((x) => x.e.type === 'run.failed'))
    await adapter.resume({ ...cfg(), nativeRef: SESSION })
    expect(spawned).toHaveLength(2)
    expect(spawned[1]!.args.slice(-2)).toEqual(['--resume', SESSION])
    // The new process asks again with the same request id.
    spawned[1]!.child.emitLine({ type: 'control_request', request_id: id, request })
    await waitFor(() => events.filter((x) => x.e.type === 'request.opened').length === 2)
    await adapter.answer('run-1', id, { kind: 'approval', decision: 'decline' })
    await adapter.answer('run-1', id, { kind: 'approval', decision: 'decline' })
    expect(spawned[1]!.child.controlResponses(id)).toHaveLength(1)
  })

  it('control_cancel_request closes the request', async () => {
    const { adapter, child, events, waitFor } = setup('approval')
    await adapter.start(cfg(), msg('write the file'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const { id } = fixtureRequest('approval')
    child().emitLine({ type: 'control_cancel_request', request_id: id })
    await waitFor(() => events.some((x) => x.e.type === 'request.closed'))
    await expect(adapter.answer('run-1', id, { kind: 'approval', decision: 'accept' })).rejects.toThrow(id)
  })

  it('send mid-turn writes to the same process and the CLI folds it into the turn', async () => {
    const { adapter, spawned, child, events, types, waitFor } = setup('queued', {
      holdAfter: (m) => m['type'] === 'assistant',
    })
    await adapter.start(cfg(), msg('sleep then reply'))
    await waitFor(() => types().includes('tool.started'))
    await adapter.send('run-1', msg('Now reply with exactly: QUEUED-OK'))
    expect(child().userMessages).toHaveLength(2)
    expect(spawned).toHaveLength(1)
    child().release()
    await waitFor(() => types().includes('turn.completed'))
    expect(types().filter((t) => t === 'turn.started')).toHaveLength(1)
    expect(events.filter((x) => x.e.type === 'message').at(-1)!.e).toMatchObject({ text: 'QUEUED-OK', final: true })
  })

  it('interrupt sends the control request and drops late events of the interrupted turn', async () => {
    const { adapter, child, events, types, waitFor, heldMidTurn } = setup('interrupt', {
      holdAfter: (m) => m['type'] === 'assistant',
    })
    await adapter.start(cfg(), msg('Write a 600 word essay about orbits.'))
    await waitFor(heldMidTurn)
    await adapter.interrupt('run-1')
    const sent = child().controlRequests('interrupt')
    expect(sent).toHaveLength(1)
    expect(sent[0]!['request']).toEqual({ subtype: 'interrupt' })

    // The rest of the interrupted turn (partial text, the aborted error result) arrives late.
    child().release()
    await waitFor(() => !child().turnActive)
    await new Promise((r) => setTimeout(r, 50))
    expect(types()).toEqual(['run.started', 'turn.started'])

    await adapter.send('run-1', msg('Reply with exactly: AFTER-INTERRUPT'))
    await waitFor(() => types().includes('turn.completed'))
    expect(types()).toEqual(['run.started', 'turn.started', 'turn.started', 'message', 'turn.completed'])
    expect(events.find((x) => x.e.type === 'message')!.e).toMatchObject({ text: 'AFTER-INTERRUPT', final: true })
    // Several fake-child round trips: past vitest's 5 s default when the machine runs suites in parallel.
  }, 20_000)

  it('interrupt with no open turn is a no-op', async () => {
    const { adapter, child, types, waitFor } = setup('simple')
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => types().includes('turn.completed'))
    await adapter.interrupt('run-1')
    expect(child().controlRequests('interrupt')).toHaveLength(0)
  })

  it('exit mid-turn fails run with stderr tail', async () => {
    const { adapter, child, events, waitFor } = setup('simple', { holdAfter: (m) => m['type'] === 'system' })
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => events.some((x) => x.e.type === 'turn.started'))
    // stderr arrives after 'exit' and ends without a newline: both must reach the message.
    const lines = Array.from({ length: 24 }, (_, i) => `stderr line ${i + 1}`)
    child().die(1, lines, 'stderr line 25')
    await waitFor(() => events.some((x) => x.e.type === 'run.failed'))

    const failed = events.filter((x) => x.e.type === 'run.failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]!.runId).toBe('run-1')
    const message = (failed[0]!.e as { message: string }).message
    expect(message).toContain('claude exited (code 1)')
    expect(message).toContain('stderr line 6')
    expect(message).toContain('stderr line 25')
    expect(message).not.toContain('stderr line 5\n')
    expect(message.split('\n').filter((l) => l.startsWith('stderr line'))).toHaveLength(20)
    await expect(adapter.send('run-1', msg('more'))).rejects.toThrow(/run-1/)
  })

  it('rechecks managed access after preparing skills and before spawning a resumed child', async () => {
    let allowed = true
    const { adapter, spawned } = setup([], {}, {}, {
      injectSkills: async () => {
        allowed = false
        return noSkills()
      },
    })
    const run = { ...cfg({ endsWithOrbit: true }), nativeRef: SESSION }
    await expect(adapter.resume(run, undefined, () => {
      if (!allowed) throw new Error('Project replaced')
    })).rejects.toThrow('Project replaced')
    expect(spawned).toHaveLength(0)
  })

  it('exit while idle does not fail the run; the next send resumes the session in a new process', async () => {
    const { adapter, spawned, events, types, waitFor } = setup('two-turns')
    await adapter.start(cfg(), msg('Remember PLUM. Reply OK.'))
    await waitFor(() => types().includes('turn.completed'))
    spawned[0]!.child.die(0)
    await new Promise((r) => setTimeout(r, 50))
    expect(types()).not.toContain('run.failed')

    await adapter.send('run-1', msg('What word?'))
    expect(spawned).toHaveLength(2)
    expect(spawned[1]!.args.slice(-2)).toEqual(['--resume', SESSION])
    expect(spawned[1]!.child.received.map((m) => m['type'])).toEqual(['control_request', 'user'])
    expect(events.filter((x) => x.e.type === 'run.started')).toHaveLength(1)
  })

  it('not-logged-in result surfaces as "claude is not logged in"', async () => {
    const { adapter, child, events, waitFor } = setup('not-logged-in')
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => events.some((x) => x.e.type === 'run.failed'))
    // The real CLI then exits 1 with empty stderr; that must not add a second failure.
    child().die(1)
    await new Promise((r) => setTimeout(r, 50))
    const failed = events.filter((x) => x.e.type === 'run.failed')
    expect(failed.map((x) => x.e)).toEqual([{ type: 'run.failed', message: NOT_LOGGED_IN }])
    expect(NOT_LOGGED_IN).toBe('claude is not logged in. Run `claude` in a terminal and sign in.')
    expect(events.some((x) => x.e.type === 'turn.completed')).toBe(false)
  })

  it('not-logged-in stderr surfaces as "claude is not logged in"', async () => {
    const { adapter, child, events, waitFor } = setup('simple', { holdAfter: (m) => m['type'] === 'system' })
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => events.some((x) => x.e.type === 'turn.started'))
    child().die(1, [], 'Not logged in · Please run /login')
    await waitFor(() => events.some((x) => x.e.type === 'run.failed'))
    expect(events.find((x) => x.e.type === 'run.failed')!.e).toEqual({ type: 'run.failed', message: NOT_LOGGED_IN })
  })

  it('an error result fails the run with the result text', async () => {
    const { adapter, child, events, waitFor } = setup('simple', { holdAfter: (m) => m['type'] === 'system' })
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => events.some((x) => x.e.type === 'turn.started'))
    child().emitLine({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API Error: overloaded' })
    await waitFor(() => events.some((x) => x.e.type === 'run.failed'))
    expect(events.find((x) => x.e.type === 'run.failed')!.e).toEqual({ type: 'run.failed', message: 'API Error: overloaded' })
  })

  it('does not spend a delivery reservation if the child cannot spawn', async () => {
    const adapter = new ClaudeAdapter({ injectSkills: noSkills, binPath: '/fake/claude', env: {}, spawn: () => { throw new Error('no keeper') } })
    const beforeWrite = vi.fn()
    await expect(adapter.start(cfg(), { ...msg('hello'), beforeWrite })).rejects.toThrow('no keeper')
    expect(beforeWrite).not.toHaveBeenCalled()
  })

  it('missing claude binary rejects with "claude not found"', async () => {
    const adapter = new ClaudeAdapter({ injectSkills: noSkills, env: { ORBIT_CLAUDE_BIN: '/nonexistent/orbit/claude' } })
    await expect(adapter.start(cfg(), msg('hi'))).rejects.toThrow(/claude not found at \/nonexistent\/orbit\/claude/)
    vi.stubEnv('PATH', '/nonexistent/orbit-bin:/nonexistent/other-bin')
    try {
      await expect(resolveClaudeBin({})).rejects.toThrow('claude not found on PATH. Install Claude Code or set ORBIT_CLAUDE_BIN.')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('finds claude on Orbit’s PATH once for every caller, and again when the PATH changes or the binary is gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-claude-bin-'))
    const [early, a, b] = ['early', 'a', 'b'].map((name) => join(dir, name))
    const claudeIn = (folder: string) => {
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'claude'), '#!/bin/sh\n')
      chmodSync(join(folder, 'claude'), 0o755)
      return join(folder, 'claude')
    }
    claudeIn(a!)
    claudeIn(b!)
    vi.stubEnv('PATH', [early, a, b].join(':'))
    try {
      expect(await resolveClaudeBin({})).toBe(join(a!, 'claude'))
      // Remembered: a claude installed earlier on the same PATH is not looked for while the found one stays.
      const earlier = claudeIn(early!)
      expect(await resolveClaudeBin({})).toBe(join(a!, 'claude'))
      // The remembered one gone (a reinstall moved it): looked up again.
      rmSync(join(a!, 'claude'))
      expect(await resolveClaudeBin({})).toBe(earlier)
      // A new PATH (the terminal's, adopted at launch): looked up again.
      vi.stubEnv('PATH', b!)
      expect(await resolveClaudeBin({})).toBe(join(b!, 'claude'))
      // An adapter whose env sets its own PATH (a stub first) starts claude with that PATH, so finds it there.
      const stub = claudeIn(join(dir, 'stub'))
      expect(await resolveClaudeBin({ PATH: [join(dir, 'stub'), b].join(':') })).toBe(stub)
      expect(await resolveClaudeBin({})).toBe(join(b!, 'claude'))
    } finally {
      vi.unstubAllEnvs()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  describe('idle children', () => {
    const IDLE = 10 * 60_000
    // vi.waitFor advances fake timers on every check, so these tests poll on setImmediate, which stays real.
    const until = async (pred: () => boolean) => {
      for (let i = 0; i < 500 && !pred(); i++) await new Promise((r) => setImmediate(r))
      expect(pred()).toBe(true)
    }
    afterEach(() => vi.useRealTimers())

    it('an idle child stops after the idle timeout and the next send resumes the session', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const { adapter, spawned, events, types } = setup('two-turns', {}, {}, { idleTimeoutMs: IDLE })
      await adapter.start(cfg(), msg('first'))
      await until(() => types().includes('turn.completed'))
      expect(adapter.holdsLive('run-1')).toBe(true)
      expect(adapter.holdsLive('run-2')).toBe(false)
      vi.advanceTimersByTime(IDLE - 1)
      expect(spawned[0]!.child.killed).toBe(false)
      // Idle with its child alive, a background agent's approval still reaches Orbit: the session counts as held.
      expect(adapter.holdsLive('run-1')).toBe(true)
      let closed = false
      spawned[0]!.child.once('close', () => (closed = true))
      vi.advanceTimersByTime(1)
      await until(() => spawned[0]!.child.killed)
      // The kill lands as 'close' a few ticks later; a stopped child never fails its run.
      await until(() => closed)
      expect(adapter.holdsLive('run-1')).toBe(false)
      expect(events.some((x) => x.e.type === 'run.failed')).toBe(false)
      await adapter.send('run-1', msg('second'))
      expect(adapter.holdsLive('run-1')).toBe(true)
      expect(spawned).toHaveLength(2)
      expect(spawned[1]!.args).toContain('--resume')
      await until(() => spawned[1]!.child.userMessages.length === 1)
      expect(events.some((x) => x.e.type === 'run.failed')).toBe(false)
    })

    it('a speed picked while the child is stopped for idle is gated like a launch on the next send', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const { adapter, spawned, events, types } = setup('two-turns', {}, {}, { idleTimeoutMs: IDLE, cliVersion: async () => '2.1.319' })
      await adapter.start(cfg({ model: 'claude-fable-5-2' }), msg('first'))
      await until(() => types().includes('turn.completed'))
      vi.advanceTimersByTime(IDLE)
      await until(() => spawned[0]!.child.killed)
      adapter.setFast('run-1', true)
      await adapter.send('run-1', msg('second'))
      expect(spawned).toHaveLength(2)
      expect(JSON.parse(spawned[1]!.args[spawned[1]!.args.indexOf('--settings') + 1]!)).toEqual(launched(false))
      expect(events.filter((x) => x.e.type === 'speed.standard').map((x) => x.e)).toEqual([
        { type: 'speed.standard', message: fastNeedsCli('2.1.321', '2.1.319') },
      ])
    })

    it('a busy child is never stopped for being quiet, and activity restarts the idle clock', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const { adapter, spawned, child, types } = setup('simple', { holdAfter: (m) => m['type'] === 'system' }, {}, { idleTimeoutMs: IDLE })
      await adapter.start(cfg(), msg('hi'))
      await until(() => types().includes('turn.started'))
      vi.advanceTimersByTime(3 * IDLE)
      expect(spawned[0]!.child.killed).toBe(false)
      child().release()
      await until(() => types().includes('turn.completed'))
      vi.advanceTimersByTime(IDLE - 1)
      expect(spawned[0]!.child.killed).toBe(false)
      vi.advanceTimersByTime(IDLE)
      await until(() => spawned[0]!.child.killed)
    })

    it('a quiet child is kept while its record shows background jobs running; the idle clock starts once none are', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      let jobs: BackgroundJob[] = [{ id: 'agent-1', kind: 'agent', name: 'Review the diff', startedAt: null, activity: null }]
      const asked: string[] = []
      const pendingJobs = async (ref: string) => {
        asked.push(ref)
        return jobs
      }
      const { adapter, spawned, types } = setup('two-turns', {}, {}, { idleTimeoutMs: IDLE, pendingJobs })
      const { nativeRef } = await adapter.start(cfg(), msg('first'))
      await until(() => types().includes('turn.completed'))
      const flush = async () => {
        for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
      }
      // Well past the idle timeout, checked each JOBS_CHECK_MS: the agent still runs, so the child stays.
      for (let t = 0; t < 3 * IDLE; t += JOBS_CHECK_MS) {
        vi.advanceTimersByTime(JOBS_CHECK_MS)
        await flush()
      }
      expect(spawned[0]!.child.killed).toBe(false)
      expect(asked.length).toBeGreaterThan(3)
      expect(new Set(asked)).toEqual(new Set([nativeRef]))
      // The agent ended: a full idle timeout from the last time it was seen running, then the child is stopped.
      jobs = []
      vi.advanceTimersByTime(JOBS_CHECK_MS)
      await flush()
      expect(spawned[0]!.child.killed).toBe(false)
      vi.advanceTimersByTime(IDLE - 2 * JOBS_CHECK_MS)
      await flush()
      expect(spawned[0]!.child.killed).toBe(false)
      vi.advanceTimersByTime(2 * JOBS_CHECK_MS)
      await until(() => spawned[0]!.child.killed)
    })

    it('a child released to another process is stopped once its own jobs end, without the idle wait', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      let jobs: BackgroundJob[] = [{ id: 'agent-1', kind: 'agent', name: 'Review the diff', startedAt: null, activity: null }]
      const { adapter, spawned, types } = setup('two-turns', {}, {}, { idleTimeoutMs: IDLE, pendingJobs: async () => jobs })
      await adapter.start(cfg(), msg('first'))
      await until(() => types().includes('turn.completed'))
      expect(adapter.holdsLive('run-1')).toBe(true)
      adapter.releaseWhenIdle('run-1')
      const flush = async () => {
        for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
      }
      vi.advanceTimersByTime(0)
      await flush()
      // Its own agent still runs: kept, and checked again.
      expect(spawned[0]!.child.killed).toBe(false)
      // Alive but released: the session's approvals are no longer Orbit's to answer.
      expect(adapter.holdsLive('run-1')).toBe(false)
      jobs = []
      vi.advanceTimersByTime(JOBS_CHECK_MS)
      await until(() => spawned[0]!.child.killed)
    })

    it('a released child waiting on its jobs or its turn is checked every jobs check, never in a tight loop (real timers)', async () => {
      vi.useRealTimers()
      let reads = 0
      const pendingJobs = async () => {
        reads++
        return [{ id: 'agent-1', kind: 'agent' as const, name: 'Review the diff', startedAt: null, activity: null }]
      }
      // Jobs running: a read each check.
      const idle = setup('two-turns', {}, {}, { idleTimeoutMs: IDLE, pendingJobs, jobsCheckMs: 40 })
      await idle.adapter.start(cfg(), msg('first'))
      await idle.waitFor(() => idle.types().includes('turn.completed'))
      idle.adapter.releaseWhenIdle('run-1')
      await new Promise((r) => setTimeout(r, 300))
      expect(reads).toBeGreaterThanOrEqual(2)
      expect(reads).toBeLessThanOrEqual(10)
      expect(idle.spawned[0]!.child.killed).toBe(false)
      await idle.adapter.stop('run-1')
      // Mid-turn: no read, and no timer spinning while it waits.
      const busy = setup('simple', { holdAfter: (m) => m['type'] === 'system' }, {}, { idleTimeoutMs: IDLE, pendingJobs, jobsCheckMs: 40 })
      await busy.adapter.start(cfg(), msg('hi'))
      await busy.waitFor(() => busy.types().includes('turn.started'))
      const timers = vi.spyOn(globalThis, 'setTimeout')
      reads = 0
      busy.adapter.releaseWhenIdle('run-1')
      await new Promise((r) => setTimeout(r, 300))
      const armed = timers.mock.calls.length
      timers.mockRestore()
      expect(reads).toBe(0)
      expect(armed).toBeLessThanOrEqual(12)
      expect(busy.spawned[0]!.child.killed).toBe(false)
      await busy.adapter.stop('run-1')
    })

    /** A loop /loop scheduled in the session (CronCreate), as its record shows it. */
    const LOOP: BackgroundJob = { id: '2ba80af3', kind: 'loop', name: 'say LOOP-TICK', startedAt: null, activity: null }

    it('an idle child with a loop job is not stopped', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const { adapter, spawned, types } = setup('two-turns', {}, {}, { idleTimeoutMs: IDLE, pendingJobs: async () => [LOOP] })
      await adapter.start(cfg(), msg('/loop 1m say LOOP-TICK'))
      await until(() => types().includes('turn.completed'))
      for (let t = 0; t < 3 * IDLE; t += JOBS_CHECK_MS) {
        vi.advanceTimersByTime(JOBS_CHECK_MS)
        for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
      }
      expect(spawned[0]!.child.killed).toBe(false)
    })

    /** Whether a child was sent Stop's message (Claude cancelling the loop is the fake's record then showing none). */
    const stopSent = (c: { userMessages: Record<string, unknown>[] }) => c.userMessages.some((m) => JSON.stringify(m).includes(STOP_LOOP_TAG))
    /** A can_use_tool request from the child, as the CLI sends one. */
    const asks = (id: string, tool: string, input: Record<string, unknown>) => ({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: tool, input } })
    const decision = (c: { controlResponses: (id: string) => Record<string, unknown>[] }, id: string) =>
      ((c.controlResponses(id)[0]?.['response'] as Record<string, unknown> | undefined)?.['response'] as { behavior?: string } | undefined)?.behavior
    /** The command line of the child Stop starts to cancel the loop of session SESSION (model as cfg()). */
    const STOP_ARGS = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      'claude-haiku-5-5',
      '--permission-prompts',
      'host',
      '--permission-prompt-tool',
      'stdio',
      '--permission-mode',
      'default',
      '--tools',
      'CronDelete,ScheduleWakeup',
      '--strict-mcp-config',
      '--setting-sources',
      '',
      '--resume',
      SESSION,
    ]

    it('Stop on a run with a loop stops its child and has Claude cancel the loop in a restricted child of its own, then stops that one (R1)', async () => {
      const cancelled = () => spawned.slice(1).some((s) => stopSent(s.child))
      const { adapter, spawned, events, types, waitFor } = setup('two-turns', {}, {}, { idleTimeoutMs: IDLE, pendingJobs: async () => (cancelled() ? [] : [LOOP]) })
      await adapter.start(cfg({ permissionProfile: 'full' }), msg('/loop 1m say LOOP-TICK'))
      await waitFor(() => types().includes('turn.completed'))
      const seen = events.length
      expect((await adapter.interrupt('run-1'))?.shortfall).toBeUndefined()
      const live = spawned[0]!.child
      // Between turns: nothing to interrupt; the live child is stopped and is never sent the cancelling message.
      expect(live.controlRequests('interrupt')).toHaveLength(0)
      expect(live.killed).toBe(true)
      expect(stopSent(live)).toBe(false)
      // The restricted child: only the two cancelling tools, no MCP server, no settings file, default mode, whatever
      // the session's own mode (bypass here).
      expect(spawned).toHaveLength(2)
      expect(spawned[1]!.args).toEqual(STOP_ARGS)
      expect(spawned[1]!.cwd).toBe('/tmp/orbit-test-folder')
      const stopper = spawned[1]!.child
      expect(stopper.received[0]).toEqual({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } })
      const said = stopper.userMessages
      expect(said).toHaveLength(1)
      expect(JSON.stringify(said[0]!['message'])).toContain('CronDelete for each of these job ids: 2ba80af3')
      expect(typeof said[0]!['uuid']).toBe('string')
      expect(stopper.killed).toBe(true)
      // None of that child's turn reaches the run.
      await new Promise((r) => setImmediate(r))
      expect(events.slice(seen).filter((x) => x.e.type !== 'heartbeat')).toEqual([])
      // The run's own resume later is unchanged: its normal launch, its own mode.
      await adapter.send('run-1', msg('second'))
      const next = spawned[2]!.args
      expect(next.slice(-2)).toEqual(['--resume', SESSION])
      expect(next[next.indexOf('--permission-mode') + 1]).toBe('bypassPermissions')
      expect(next).not.toContain('--setting-sources')
    })

    it('in the restricted child only the exact cancel passes, a loop tick firing there included; nothing asks the run (R1)', async () => {
      let cancelled = false
      const { adapter, spawned, events, waitFor, types } = setup('simple', {}, {}, { pendingJobs: async () => (cancelled ? [] : [LOOP]), stopLoopMs: 60_000 }, [])
      await adapter.start(cfg(), msg('/loop 1m say LOOP-TICK'))
      await waitFor(() => types().includes('turn.completed'))
      const stopped = adapter.interrupt('run-1')
      await waitFor(() => spawned.length === 2 && spawned[1]!.child.userMessages.length === 1)
      const stopper = spawned[1]!.child
      const uuid = String(stopper.userMessages[0]!['uuid'])
      // A loop tick the resumed session fires first: it gets no more leave than Orbit's own turn, and its end is not
      // the end Stop waits for.
      stopper.emitLine({ type: 'command_lifecycle', command_uuid: 'tick-1', state: 'started', wakeup_source: 'schedule_wakeup' })
      stopper.emitLine(asks('r-tick-bash', 'Bash', { command: 'ls' }))
      stopper.emitLine({ type: 'result', subtype: 'success', is_error: false, result: 'LOOP-TICK', session_id: SESSION })
      // Then Orbit's own turn.
      stopper.emitLine({ type: 'command_lifecycle', command_uuid: uuid, state: 'started' })
      stopper.emitLine(asks('r-delete', 'CronDelete', { id: '2ba80af3' }))
      stopper.emitLine(asks('r-unknown', 'CronDelete', { id: 'ffffffff' }))
      stopper.emitLine(asks('r-delete-more', 'CronDelete', { id: '2ba80af3', durable: true }))
      stopper.emitLine(asks('r-wake-stop', 'ScheduleWakeup', { stop: true }))
      stopper.emitLine(asks('r-wake-stop-more', 'ScheduleWakeup', { stop: true, prompt: 'again' }))
      stopper.emitLine(asks('r-wake', 'ScheduleWakeup', { delaySeconds: 60, prompt: 'again' }))
      stopper.emitLine(asks('r-bash', 'Bash', { command: 'ls' }))
      stopper.emitLine({ type: 'control_request', request_id: 'r-other', request: { subtype: 'mcp_message' } })
      await waitFor(() => stopper.controlResponses('r-other').length === 1)
      const ids = ['r-tick-bash', 'r-delete', 'r-unknown', 'r-delete-more', 'r-wake-stop', 'r-wake-stop-more', 'r-wake', 'r-bash']
      expect(ids.map((id) => decision(stopper, id))).toEqual(['deny', 'allow', 'deny', 'deny', 'allow', 'deny', 'deny', 'deny'])
      expect((stopper.controlResponses('r-other')[0]!['response'] as Record<string, unknown>)['subtype']).toBe('error')
      // What is allowed runs with exactly the input allowed.
      const updated = (id: string) => ((stopper.controlResponses(id)[0]!['response'] as Record<string, unknown>)['response'] as { updatedInput?: unknown }).updatedInput
      expect([updated('r-delete'), updated('r-wake-stop')]).toEqual([{ id: '2ba80af3' }, { stop: true }])
      // The tick's end did not end the wait; Orbit's turn's end does.
      expect(stopper.killed).toBe(false)
      cancelled = true
      stopper.emitLine({ type: 'result', subtype: 'success', is_error: false, result: 'Loop stopped.', session_id: SESSION })
      expect((await stopped)?.shortfall).toBeUndefined()
      expect(stopper.killed).toBe(true)
      expect(events.filter((x) => x.e.type === 'request.opened')).toEqual([])
    })

    it('a cancelling turn that does not end in time is stopped with its child; the record then decides, either way (R1)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      let cancelled = false
      const { adapter, spawned, waitFor, types } = setup('simple', {}, {}, { pendingJobs: async () => (cancelled ? [] : [LOOP]), stopLoopMs: 60_000 }, [])
      await adapter.start(cfg(), msg('/loop 1m say LOOP-TICK'))
      await waitFor(() => types().includes('turn.completed'))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const stopped = adapter.interrupt('run-1')
      await waitFor(() => spawned.length === 2 && spawned[1]!.child.userMessages.length === 1)
      const stopper = spawned[1]!.child
      // Its turn starts and deletes the job, then never ends.
      stopper.emitLine({ type: 'command_lifecycle', command_uuid: String(stopper.userMessages[0]!['uuid']), state: 'started' })
      cancelled = true
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
      expect(stopper.killed).toBe(false)
      await vi.advanceTimersByTimeAsync(60_000)
      expect((await stopped)?.shortfall).toBeUndefined()
      vi.useRealTimers()
      expect(stopper.killed).toBe(true)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('its turn did not end within 60s'))
      warn.mockRestore()
    })

    it('a restricted child that exits before its turn ends ends the wait at once; a record still showing the loop is the shortfall (R1)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { adapter, spawned, waitFor, types } = setup('simple', {}, {}, { pendingJobs: async () => [LOOP], stopLoopMs: 60_000 }, [])
      await adapter.start(cfg(), msg('/loop 1m say LOOP-TICK'))
      await waitFor(() => types().includes('turn.completed'))
      // Stop's clock is frozen: only the child's exit can end its wait.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const stopped = adapter.interrupt('run-1')
      await waitFor(() => spawned.length === 2 && spawned[1]!.child.userMessages.length === 1)
      spawned[1]!.child.die(1, ['Error: placeholder crash'])
      expect(await stopped).toEqual({ shortfall: LOOP_STILL_SCHEDULED, unfinished: true })
      vi.useRealTimers()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${LOOP_STILL_SCHEDULED} (its record still shows 2ba80af3; claude exited (code 1) before its turn ended`))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('placeholder crash'))
      warn.mockRestore()
    })

    it('when the record still shows the loop after the cancelling turn, Stop says so and logs it (R1)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { adapter, spawned, waitFor, types } = setup('two-turns', {}, {}, { pendingJobs: async () => [LOOP] })
      await adapter.start(cfg(), msg('/loop 1m say LOOP-TICK'))
      await waitFor(() => types().includes('turn.completed'))
      expect(await adapter.interrupt('run-1')).toEqual({ shortfall: LOOP_STILL_SCHEDULED, unfinished: true })
      expect(spawned[1]!.child.killed).toBe(true)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${LOOP_STILL_SCHEDULED} (its record still shows 2ba80af3)`))
      warn.mockRestore()
    })

    it('a shell or agent still running beside the loop keeps the live child: no restricted child, and Stop says why (C10, R1)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const SHELL: BackgroundJob = { id: 'b1', kind: 'shell', name: 'npm test', startedAt: null, activity: null }
      const { adapter, spawned, waitFor, types } = setup('two-turns', {}, {}, { pendingJobs: async () => [LOOP, SHELL] })
      await adapter.start(cfg(), msg('/loop 1m say LOOP-TICK'))
      await waitFor(() => types().includes('turn.completed'))
      expect(await adapter.interrupt('run-1')).toEqual({ shortfall: LOOP_KEPT_FOR_JOBS, unfinished: true })
      expect(spawned).toHaveLength(1)
      expect(spawned[0]!.child.killed).toBe(false)
      expect(stopSent(spawned[0]!.child)).toBe(false)
      warn.mockRestore()
      await adapter.stop('run-1')
    })

    it('a record that cannot be read at Stop is a shortfall: the loop may still be scheduled (C11)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { adapter, spawned, waitFor, types } = setup('two-turns', {}, {}, {
        pendingJobs: async () => {
          throw new Error('EACCES')
        },
      })
      await adapter.start(cfg(), msg('hi'))
      await waitFor(() => types().includes('turn.completed'))
      expect((await adapter.interrupt('run-1'))?.shortfall).toMatch(/could not read this session's record/)
      expect(spawned).toHaveLength(1)
      warn.mockRestore()
      await adapter.stop('run-1')
    })

    it('Stop in a turn of a looping run interrupts it first, then stops the child and cancels the loop in a restricted one (R1)', async () => {
      const cancelled = () => spawned.slice(1).some((s) => stopSent(s.child))
      const { adapter, spawned, child, types, waitFor } = setup('two-turns', { holdAfter: (m) => m['type'] === 'system', queueMidTurn: true }, {}, { pendingJobs: async () => (cancelled() ? [] : [LOOP]) })
      await adapter.start(cfg(), msg('/loop 1m say LOOP-TICK'))
      await waitFor(() => types().includes('turn.started'))
      expect((await adapter.interrupt('run-1'))?.shortfall).toBeUndefined()
      expect(child().controlRequests('interrupt')).toHaveLength(1)
      expect(child().killed).toBe(true)
      expect(spawned[1]!.args).toEqual(STOP_ARGS)
      expect(spawned[1]!.child.killed).toBe(true)
      expect(types()).toEqual(['run.started', 'turn.started'])
    })

    it('Stop with no live child (a failed run, one from an earlier launch) cancels a loop on record in the restricted child alone (B4, R1)', async () => {
      const cancelled = () => spawned.some((s) => stopSent(s.child))
      const { adapter, spawned } = setup('two-turns', {}, {}, { pendingJobs: async () => (cancelled() ? [] : [LOOP]) })
      // No loop on record given: nothing to do with no session.
      expect((await adapter.interrupt('run-1'))?.shortfall).toBeUndefined()
      expect(spawned).toHaveLength(0)
      expect((await adapter.interrupt('run-1', { ...cfg({ endsWithOrbit: true }), nativeRef: SESSION }))?.shortfall).toBeUndefined()
      expect(spawned).toHaveLength(1)
      expect(spawned[0]!.args).toEqual(STOP_ARGS)
      expect(spawned[0]!.child.killed).toBe(true)
      expect(adapter.hold('run-1').live).toBe(false)
    })

    /** Ends the restricted child's cancelling turn as Claude does. */
    const cancelTurnEnds = (stopper: FakeClaude) => {
      stopper.emitLine({ type: 'command_lifecycle', command_uuid: String(stopper.userMessages[0]!['uuid']), state: 'started' })
      stopper.emitLine({ type: 'result', subtype: 'success', is_error: false, result: 'Loop stopped.', session_id: SESSION })
    }

    it('a send while the restricted child runs is refused, never a second process on the session; one after the Stop resumes it (R1, F1)', async () => {
      let cancelled = false
      const { adapter, spawned, waitFor, types } = setup('two-turns', {}, {}, { pendingJobs: async () => (cancelled ? [] : [LOOP]), stopLoopMs: 60_000 }, [])
      await adapter.start(cfg(), msg('/loop 1m say LOOP-TICK'))
      await waitFor(() => types().includes('turn.completed'))
      const stopped = adapter.interrupt('run-1')
      await waitFor(() => spawned.length === 2 && spawned[1]!.child.userMessages.length === 1)
      const stopper = spawned[1]!.child
      // Sent while the restricted child runs: the supervisor's gate is closed, so their signals come aborted.
      const stop = new AbortController()
      stop.abort()
      const sent = adapter.send('run-1', msg('next'), stop.signal)
      const voice = adapter.resume({ ...cfg(), nativeRef: SESSION }, stop.signal)
      cancelled = true
      cancelTurnEnds(stopper)
      expect((await stopped)?.shortfall).toBeUndefined()
      await expect(sent).rejects.toBeInstanceOf(StoppedBeforeSendError)
      await expect(voice).rejects.toBeInstanceOf(StoppedBeforeSendError)
      expect(stopper.killed).toBe(true)
      expect(spawned).toHaveLength(2)
      await adapter.send('run-1', msg('next'))
      expect(spawned).toHaveLength(3)
      await adapter.stop('run-1')
    })

    it('a resume in flight when Stop begins is refused before it starts a child beside the restricted one (F1)', async () => {
      let cancelled = false
      const gate = deferred()
      let injects = 0
      // The restricted child (the first spawned) answers only what the test emits; the run's own child plays two turns.
      const { adapter, spawned, waitFor } = setup([], {}, {}, {
        pendingJobs: async () => (cancelled ? [] : [LOOP]),
        stopLoopMs: 60_000,
        injectSkills: async () => {
          if (injects++ === 0) await gate.promise
          return noSkills()
        },
      }, 'two-turns')
      const run = { ...cfg({ endsWithOrbit: true }), nativeRef: SESSION }
      // A send's resume prepares the session (its skills) when Stop comes; the supervisor aborts the send's signal.
      const stop = new AbortController()
      const resumed = adapter.resume(run, stop.signal)
      await waitFor(() => injects === 1)
      stop.abort()
      const stopped = adapter.interrupt('run-1', run)
      await waitFor(() => spawned.length === 1 && spawned[0]!.child.userMessages.length === 1)
      gate.resolve()
      await expect(resumed).rejects.toBeInstanceOf(StoppedBeforeSendError)
      expect(spawned).toHaveLength(1)
      cancelled = true
      cancelTurnEnds(spawned[0]!.child)
      expect((await stopped)?.shortfall).toBeUndefined()
      // Once the Stop is over, a resume starts the session's child as usual.
      await adapter.resume(run)
      expect(spawned).toHaveLength(2)
      await adapter.stop('run-1')
    })

    it('a Stop given no loop config while a resume is in flight checks the record through that resume, cancels in the restricted child alone, and refuses the resume (F1)', async () => {
      let cancelled = false
      const gate = deferred()
      let injects = 0
      const { adapter, spawned, waitFor } = setup([], {}, {}, {
        pendingJobs: async () => (cancelled ? [] : [LOOP]),
        stopLoopMs: 60_000,
        injectSkills: async () => {
          if (injects++ === 0) await gate.promise
          return noSkills()
        },
      }, 'two-turns')
      const run = { ...cfg({ endsWithOrbit: true }), nativeRef: SESSION }
      const stop = new AbortController()
      const resumed = adapter.resume(run, stop.signal)
      await waitFor(() => injects === 1)
      // The run reads running (its send recorded), so the supervisor has no loop on record to pass.
      stop.abort()
      const stopped = adapter.interrupt('run-1')
      await waitFor(() => spawned.length === 1 && spawned[0]!.child.userMessages.length === 1)
      expect(spawned[0]!.args).toEqual(STOP_ARGS)
      gate.resolve()
      await expect(resumed).rejects.toBeInstanceOf(StoppedBeforeSendError)
      cancelled = true
      cancelTurnEnds(spawned[0]!.child)
      expect((await stopped)?.shortfall).toBeUndefined()
      expect(spawned).toHaveLength(1)
      expect(adapter.hold('run-1').live).toBe(false)
    })

    it('a Stop with no loop config on a session whose child was let go checks its record and cancels a loop there (F1)', async () => {
      let cancelled = false
      const { adapter, spawned, waitFor, types } = setup('two-turns', {}, {}, { pendingJobs: async () => (cancelled || spawned.length > 1 ? [] : [LOOP]), stopLoopMs: 60_000, idleTimeoutMs: 50 }, [])
      await adapter.start(cfg(), msg('/loop 1m say LOOP-TICK'))
      await waitFor(() => types().includes('turn.completed'))
      // The child is stopped when idle (the record read then showed no loop), the session stays.
      cancelled = true
      await waitFor(() => spawned[0]!.child.killed && !adapter.hold('run-1').live)
      cancelled = false
      const stopped = adapter.interrupt('run-1')
      await waitFor(() => spawned.length === 2 && spawned[1]!.child.userMessages.length === 1)
      expect(spawned[1]!.args).toEqual(STOP_ARGS)
      cancelled = true
      cancelTurnEnds(spawned[1]!.child)
      expect((await stopped)?.shortfall).toBeUndefined()
    })

    it("a stopped child that outlives SIGTERM is killed; one that outlives that too leaves Stop short, with no restricted child (F1)", async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { adapter, spawned, child, waitFor, types } = setup('two-turns', {}, {}, { pendingJobs: async () => [LOOP] })
      await adapter.start(cfg(), msg('/loop 1m say LOOP-TICK'))
      await waitFor(() => types().includes('turn.completed'))
      child().ignores.add('SIGTERM').add('SIGKILL')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const stopped = adapter.interrupt('run-1')
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await stopped).toMatchObject({ shortfall: expect.stringMatching(/did not exit/), unfinished: true })
      vi.useRealTimers()
      expect(child().signals).toEqual(['SIGTERM', 'SIGKILL'])
      expect(spawned).toHaveLength(1)
      warn.mockRestore()
    })

    it('a stopped child that exits on SIGKILL lets the restricted child start (F1)', async () => {
      let cancelled = false
      const { adapter, spawned, child, waitFor, types } = setup('two-turns', {}, {}, { pendingJobs: async () => (cancelled ? [] : [LOOP]), stopLoopMs: 60_000 }, [])
      await adapter.start(cfg(), msg('/loop 1m say LOOP-TICK'))
      await waitFor(() => types().includes('turn.completed'))
      child().ignores.add('SIGTERM')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const stopped = adapter.interrupt('run-1')
      await vi.advanceTimersByTimeAsync(2_000)
      expect(spawned).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(2_000)
      vi.useRealTimers()
      await waitFor(() => spawned.length === 2 && spawned[1]!.child.userMessages.length === 1)
      expect(child().signals).toEqual(['SIGTERM', 'SIGKILL'])
      cancelled = true
      cancelTurnEnds(spawned[1]!.child)
      expect((await stopped)?.shortfall).toBeUndefined()
    })

    it('an idle stop and the relaunch after it keep the bounded wait: a child that outlives SIGTERM is not killed outright (K7)', async () => {
      const { adapter, spawned, child, waitFor, types } = setup('two-turns', {}, {}, { idleTimeoutMs: 50 }, [])
      await adapter.start(cfg(), msg('hello'))
      child().ignores.add('SIGTERM')
      await waitFor(() => types().includes('turn.completed'))
      await waitFor(() => child().killed && !adapter.hold('run-1').live)
      const sent = adapter.send('run-1', msg('next'))
      // The new child waits for the old one, up to its bound (RELAUNCH_EXIT_MS, 3 s).
      await new Promise((r) => setTimeout(r, 500))
      expect(spawned).toHaveLength(1)
      await sent
      // The new child started once the wait was over, beside the old one, which was never sent SIGKILL.
      expect(spawned).toHaveLength(2)
      expect(child().signals).toEqual(['SIGTERM'])
      await adapter.stop('run-1')
    })

    it('a Stop on a loop kills outright a child an idle stop left running, before the restricted child starts (K7)', async () => {
      let cancelled = false
      const { adapter, spawned, child, waitFor, types } = setup('two-turns', {}, {}, { pendingJobs: async () => (cancelled || spawned.length > 1 ? [] : [LOOP]), stopLoopMs: 60_000, idleTimeoutMs: 50 }, [])
      await adapter.start(cfg(), msg('/loop 1m say LOOP-TICK'))
      child().ignores.add('SIGTERM')
      await waitFor(() => types().includes('turn.completed'))
      // Stopped when idle (the record read then showed no loop); it outlives SIGTERM.
      cancelled = true
      await waitFor(() => child().killed && !adapter.hold('run-1').live)
      cancelled = false
      const stopped = adapter.interrupt('run-1')
      await waitFor(() => spawned.length === 2 && spawned[1]!.child.userMessages.length === 1)
      expect(child().signals).toEqual(['SIGTERM', 'SIGKILL'])
      expect(spawned[1]!.args).toEqual(STOP_ARGS)
      cancelled = true
      cancelTurnEnds(spawned[1]!.child)
      expect((await stopped)?.shortfall).toBeUndefined()
    })

    it('a restricted child that outlives SIGTERM is killed, and while it lives no child of the run starts (F1)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      let cancelled = false
      const { adapter, spawned, waitFor, types } = setup('two-turns', {}, {}, { pendingJobs: async () => (cancelled ? [] : [LOOP]), stopLoopMs: 60_000 }, [])
      await adapter.start(cfg(), msg('/loop 1m say LOOP-TICK'))
      await waitFor(() => types().includes('turn.completed'))
      const stopped = adapter.interrupt('run-1')
      await waitFor(() => spawned.length === 2 && spawned[1]!.child.userMessages.length === 1)
      const stopper = spawned[1]!.child
      stopper.ignores.add('SIGTERM').add('SIGKILL')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      cancelled = true
      cancelTurnEnds(stopper)
      await vi.advanceTimersByTimeAsync(10_000)
      await stopped
      vi.useRealTimers()
      expect(stopper.signals).toEqual(['SIGTERM', 'SIGKILL'])
      // Still running: it is Orbit's, and the run's next child waits for it.
      expect(adapter.hold('run-1').live).toBe(true)
      await expect(adapter.send('run-1', msg('next'))).rejects.toBeInstanceOf(StoppedBeforeSendError)
      // A resume with no signal (a caller that has none) is refused by the restricted child alone too.
      await expect(adapter.resume({ ...cfg(), nativeRef: SESSION })).rejects.toBeInstanceOf(StoppedBeforeSendError)
      expect(spawned).toHaveLength(2)
      stopper.die(0)
      await waitFor(() => !adapter.hold('run-1').live)
      await adapter.send('run-1', msg('next'))
      expect(spawned).toHaveLength(3)
      await adapter.stop('run-1')
      warn.mockRestore()
    })

    it('no restricted child starts once Orbit is quitting (F1)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const read = deferred<BackgroundJob[]>()
      const { adapter, spawned } = setup('two-turns', {}, {}, { pendingJobs: () => read.promise })
      const stopped = adapter.interrupt('run-1', { ...cfg({ endsWithOrbit: true }), nativeRef: SESSION })
      await adapter.dispose()
      read.resolve([LOOP])
      expect(await stopped).toEqual({ shortfall: LOOP_STILL_SCHEDULED, unfinished: true })
      expect(spawned).toHaveLength(0)
      warn.mockRestore()
    })

    it("the restricted child is Orbit's while it runs: it holds the session, its pid is Orbit's, and its end is the session's release (F2)", async () => {
      let cancelled = false
      const { adapter, spawned, waitFor } = setup([], {}, {}, { pendingJobs: async () => (cancelled ? [] : [LOOP]), stopLoopMs: 60_000 })
      const stopped = adapter.interrupt('run-1', { ...cfg({ endsWithOrbit: true }), nativeRef: SESSION })
      await waitFor(() => spawned.length === 1 && spawned[0]!.child.userMessages.length === 1)
      const stopper = spawned[0]!.child
      expect(adapter.hold('run-1')).toEqual({ live: true, goneAt: null })
      expect(adapter.ownPids().has(stopper.pid)).toBe(true)
      const before = Date.now()
      cancelled = true
      cancelTurnEnds(stopper)
      expect((await stopped)?.shortfall).toBeUndefined()
      const hold = adapter.hold('run-1')
      expect(hold.live).toBe(false)
      expect(hold.goneAt).toBeGreaterThanOrEqual(before)
    })

    it('a cancellation that falls short keeps the Stop unfinished until a Stop finds no loop on record (F3)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      let loops: BackgroundJob[] = [LOOP]
      // Each restricted child plays a turn that answers without cancelling anything.
      const { adapter, spawned } = setup('two-turns', {}, {}, { pendingJobs: async () => loops })
      const run = { ...cfg({ endsWithOrbit: true }), nativeRef: SESSION }
      // Its turn ends without cancelling: the record still shows the loop.
      expect(await adapter.interrupt('run-1', run)).toEqual({ shortfall: LOOP_STILL_SCHEDULED, unfinished: true })
      // A retry spawns the restricted child again.
      expect(await adapter.interrupt('run-1', run)).toEqual({ shortfall: LOOP_STILL_SCHEDULED, unfinished: true })
      expect(spawned).toHaveLength(2)
      loops = []
      expect(await adapter.interrupt('run-1', run)).toEqual({ unfinished: false })
      warn.mockRestore()
    })

    it('a record that cannot be read stops the quiet child as before', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const pendingJobs = async () => {
        throw new Error('Placeholder read failure')
      }
      const { adapter, spawned, types } = setup('two-turns', {}, {}, { idleTimeoutMs: IDLE, pendingJobs })
      await adapter.start(cfg(), msg('first'))
      await until(() => types().includes('turn.completed'))
      vi.advanceTimersByTime(IDLE)
      await until(() => spawned[0]!.child.killed)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Placeholder read failure'))
      warn.mockRestore()
    })
  })

  it('stop and dispose kill the process without failing the run', async () => {
    const { adapter, spawned, events, waitFor } = setup('simple', { holdAfter: (m) => m['type'] === 'system' })
    await adapter.start(cfg(), msg('hi'))
    await adapter.start(cfg({ runId: 'run-2' }), msg('hi'))
    await waitFor(() => events.filter((x) => x.e.type === 'turn.started').length >= 1)
    await adapter.stop('run-1')
    adapter.dispose()
    expect(spawned.map((s) => s.child.killed)).toEqual([true, true])
    await new Promise((r) => setTimeout(r, 50))
    expect(events.some((x) => x.e.type === 'run.failed')).toBe(false)
    await expect(adapter.send('run-1', msg('more'))).rejects.toThrow(/run-1/)
    await expect(adapter.send('run-2', msg('more'))).rejects.toThrow(/run-2/)
  })

  it("hold says whether a process of Orbit's holds the session, and when the last one ended", async () => {
    const { adapter } = setup('simple', { holdAfter: (m) => m['type'] === 'system' })
    expect(adapter.hold('run-1')).toEqual({ live: false, goneAt: null })
    await adapter.start(cfg(), msg('hi'))
    expect(adapter.hold('run-1')).toEqual({ live: true, goneAt: null })
    const before = Date.now()
    await adapter.stop('run-1')
    const { live, goneAt } = adapter.hold('run-1')
    expect(live).toBe(false)
    expect(goneAt).toBeGreaterThanOrEqual(before)
  })

  it("ownPids names Orbit's live children and the ones stopped lately, then forgets those", async () => {
    const { adapter, spawned } = setup('simple', { holdAfter: (m) => m['type'] === 'system' })
    await adapter.start(cfg(), msg('hi'))
    const pid = spawned[0]!.child.pid
    expect(adapter.ownPids()).toEqual(new Set([pid]))
    await adapter.stop('run-1')
    expect(adapter.ownPids()).toEqual(new Set([pid]))
    expect(adapter.ownPids(Date.now() + RECENT_PID_MS + 1)).toEqual(new Set())
  })

  it('a new child for the run clears when its last one ended', async () => {
    const { adapter } = setup('simple')
    const { nativeRef } = await adapter.start(cfg(), msg('hi'))
    await adapter.stop('run-1')
    expect(adapter.hold('run-1').goneAt).not.toBeNull()
    await adapter.resume({ ...cfg(), nativeRef })
    expect(adapter.hold('run-1')).toEqual({ live: true, goneAt: null })
  })

  /** A ClaudeAdapter over a fixture whose turns' init events report these fast mode states, in turn order. */
  function withStates(fixture: string, states: (string | undefined)[], extra: (lines: Json[]) => Json[] = (l) => l) {
    let turn = 0
    const lines = extra(
      loadClaudeFixture(fixture).map((l) => {
        if (l['subtype'] !== 'init') return l
        const state = states[turn++]
        return state === undefined ? l : { ...l, fast_mode_state: state }
      }),
    )
    const events: NormalizedEvent[] = []
    const adapter = new ClaudeAdapter({ injectSkills: noSkills, pendingJobs: async () => [], binPath: '/fake/claude', env: {}, newSessionId: () => SESSION, spawn: () => new FakeClaude(lines, {}) })
    adapter.onEvent((_r, e) => events.push(e))
    const completed = (n: number) => vi.waitFor(() => expect(events.filter((e) => e.type === 'turn.completed')).toHaveLength(n), { timeout: 10_000 })
    const speed = () => events.filter((e) => e.type === 'speed.standard')
    return { adapter, events, completed, speed }
  }

  it('a fast run whose init says off hears, once across turns, that it runs at standard speed for good', async () => {
    const t = withStates('two-turns', ['off', 'off'])
    await t.adapter.start(cfg({ fast: true }), msg('first'))
    await t.completed(1)
    await t.adapter.send('run-1', msg('second'))
    await t.completed(2)
    expect(t.speed()).toEqual([{ type: 'speed.standard', message: FAST_DECLINED }])
  })

  it('a cooldown is said once, as temporary, and fast mode stays on for the run', async () => {
    const t = withStates('two-turns', ['cooldown', 'cooldown'])
    await t.adapter.start(cfg({ fast: true }), msg('first'))
    await t.completed(1)
    await t.adapter.send('run-1', msg('second'))
    await t.completed(2)
    expect(t.speed()).toEqual([{ type: 'speed.standard', message: FAST_COOLDOWN, temporary: true }])
  })

  it('out of usage credits: the CLI notification is said once, as temporary, with the CLI text', async () => {
    const text = 'Fast mode disabled: Out of usage credits'
    const notice = { type: 'system', subtype: 'notification', key: 'fast-mode-overage-rejected', text, priority: 'immediate', color: 'error' }
    const t = withStates('two-turns', ['on', 'on'], (lines) => lines.flatMap((l) => (l['subtype'] === 'init' ? [l, notice] : [l])))
    await t.adapter.start(cfg({ fast: true }), msg('first'))
    await t.completed(1)
    await t.adapter.send('run-1', msg('second'))
    await t.completed(2)
    // Init says on each turn (the CLI keeps fast mode on while it retries at standard speed): said once, not per turn.
    expect(t.speed()).toEqual([{ type: 'speed.standard', message: `${FAST_PAUSED} ${text}`, temporary: true }])
  })

  it('a temporary notice is said again after a turn that ran fast', async () => {
    let result = 0
    const t = withStates('two-turns', ['cooldown', 'cooldown'], (lines) =>
      // The first turn's result was billed fast (the cooldown ended); the recorded results say standard.
      lines.map((l) => (l['type'] === 'result' && result++ === 0 ? { ...l, usage: { ...(l['usage'] as Json), speed: 'fast' } } : l)),
    )
    await t.adapter.start(cfg({ fast: true }), msg('first'))
    await t.completed(1)
    await t.adapter.send('run-1', msg('second'))
    await t.completed(2)
    expect(t.speed()).toHaveLength(2)
  })

  it('a fast run whose init says on hears nothing; nor does one whose CLI reports no state, nor a standard run', async () => {
    for (const states of [['on', 'on'], [undefined, undefined]]) {
      const t = withStates('two-turns', states)
      await t.adapter.start(cfg({ fast: true }), msg('first'))
      await t.completed(1)
      expect(t.speed()).toEqual([])
    }
    const standard = withStates('two-turns', ['off', 'off'])
    await standard.adapter.start(cfg(), msg('first'))
    await standard.completed(1)
    expect(standard.speed()).toEqual([])
  })

  it('a fast run on a model this Claude Code is too old for starts and resumes standard, and says which version it needs', async () => {
    const spawned: string[][] = []
    const events: NormalizedEvent[] = []
    const adapter = new ClaudeAdapter({
      injectSkills: noSkills,
      pendingJobs: async () => [], binPath: '/fake/claude', env: {}, newSessionId: () => SESSION,
      cliVersion: async () => '2.1.319',
      spawn: (_bin, args) => (spawned.push(args), new FakeClaude(loadClaudeFixture('simple'), {})),
    })
    adapter.onEvent((_r, e) => events.push(e))
    const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf('--settings') + 1]!) as unknown
    await adapter.start(cfg({ model: 'claude-fable-5-2', fast: true }), msg('hi'))
    expect(settingsOf(spawned[0]!)).toEqual(launched(false))
    expect(events.filter((e) => e.type === 'speed.standard')).toEqual([{ type: 'speed.standard', message: fastNeedsCli('2.1.321', '2.1.319') }])
    await adapter.resume({ ...cfg({ runId: 'run-2', model: 'claude-fable-5-2', fast: true }), nativeRef: SESSION })
    expect(settingsOf(spawned[1]!)).toEqual(launched(false))
    // Opus 5.5 needs no particular version.
    await adapter.start(cfg({ runId: 'run-3', model: 'claude-opus-5-5', fast: true }), msg('hi'))
    expect(settingsOf(spawned[2]!)).toEqual(launched(true))
  })

  it('two resumes of a fast Fable run at once spawn one child and say the version once', async () => {
    const spawned: string[][] = []
    const events: NormalizedEvent[] = []
    let release!: (v: string) => void
    const slow = new Promise<string>((r) => (release = r))
    const adapter = new ClaudeAdapter({
      injectSkills: noSkills,
      pendingJobs: async () => [], binPath: '/fake/claude', env: {}, newSessionId: () => SESSION,
      cliVersion: () => slow,
      spawn: (_bin, args) => (spawned.push(args), new FakeClaude(loadClaudeFixture('simple'), {})),
    })
    adapter.onEvent((_r, e) => events.push(e))
    const resume = () => adapter.resume({ ...cfg({ model: 'claude-fable-5-2', fast: true }), nativeRef: SESSION })
    const both = Promise.all([resume(), resume()])
    release('2.1.319')
    await both
    expect(spawned).toHaveLength(1)
    expect(events.filter((e) => e.type === 'speed.standard')).toHaveLength(1)
  })

  it('a fast start on a model with no version requirement never reads the version', async () => {
    let reads = 0
    const adapter = new ClaudeAdapter({
      injectSkills: noSkills,
      pendingJobs: async () => [], binPath: '/fake/claude', env: {}, newSessionId: () => SESSION,
      cliVersion: async () => (reads++, '2.1.0'),
      spawn: () => new FakeClaude(loadClaudeFixture('simple'), {}),
    })
    await adapter.start(cfg({ model: 'claude-opus-5-5', fast: true }), msg('hi'))
    expect(reads).toBe(0)
  })

  it('a new enough Claude Code, or one whose version does not read, runs Fable 5.2 fast as asked', async () => {
    for (const version of ['2.1.321', null]) {
      const spawned: string[][] = []
      const adapter = new ClaudeAdapter({
        injectSkills: noSkills,
        pendingJobs: async () => [], binPath: '/fake/claude', env: {}, newSessionId: () => SESSION,
        cliVersion: async () => version,
        spawn: (_bin, args) => (spawned.push(args), new FakeClaude(loadClaudeFixture('simple'), {})),
      })
      await adapter.start(cfg({ model: 'claude-fable-5-2', fast: true }), msg('hi'))
      expect(JSON.parse(spawned[0]![spawned[0]!.indexOf('--settings') + 1]!)).toEqual(launched(true))
    }
  })

  it('setFast stops an idle child, and the next send resumes the session at the new speed', async () => {
    const { adapter, spawned, types, waitFor } = setup('two-turns', {}, {}, { staleGraceMs: 10 })
    const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf('--settings') + 1]!) as unknown
    await adapter.start(cfg({ model: 'claude-opus-5-5' }), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    adapter.setFast('run-1', true)
    await waitFor(() => spawned[0]!.child.killed)
    await adapter.send('run-1', msg('second'))
    expect(spawned).toHaveLength(2)
    expect(settingsOf(spawned[1]!.args)).toEqual(launched(true))
    expect(spawned[1]!.args).toContain('--resume')
  })

  it('a change made mid-turn says it waits, keeps the child for the turn, and stops it as the turn ends', async () => {
    const { adapter, spawned, events, types, waitFor } = setup('two-turns', {}, {}, { staleGraceMs: 10 })
    await adapter.start(cfg({ model: 'claude-opus-5-5' }), msg('first'))
    adapter.setFast('run-1', true) // the first turn is still running
    expect(spawned[0]!.child.killed).toBe(false)
    expect(events.filter((x) => x.e.type === 'speed.standard').map((x) => x.e)).toEqual([{ type: 'speed.standard', message: SPEED_WAITS, temporary: true }])
    await waitFor(() => types().includes('turn.completed'))
    await waitFor(() => spawned[0]!.child.killed)
  })

  it('a turn that starts within the grace after the last one (a queued message) keeps the child until it ends', async () => {
    const { adapter, spawned, types, waitFor } = setup('two-turns', { queueMidTurn: true }, {}, { staleGraceMs: 300 })
    await adapter.start(cfg({ model: 'claude-opus-5-5' }), msg('first'))
    adapter.setFast('run-1', true)
    // Queued in the last turn: written while it runs, so the CLI begins the next turn right after the result.
    await adapter.send('run-1', msg('queued'))
    await waitFor(() => types().includes('turn.completed'))
    expect(spawned).toHaveLength(1)
    await waitFor(() => types().filter((t) => t === 'turn.started').length === 2)
    expect(spawned[0]!.child.killed).toBe(false)
    await waitFor(() => types().filter((t) => t === 'turn.completed').length === 2)
    await waitFor(() => spawned[0]!.child.killed)
  })

  it('fast turned on and back off leaves the child running; with no session it is a no-op', async () => {
    const { adapter, spawned, types, waitFor } = setup('two-turns')
    adapter.setFast('nope', true)
    await adapter.start(cfg({ model: 'claude-opus-5-5' }), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    adapter.setFast('run-1', true)
    adapter.setFast('run-1', false)
    await new Promise((r) => setTimeout(r, 20))
    expect(spawned[0]!.child.killed).toBe(false)
    await adapter.send('run-1', msg('second'))
    expect(spawned).toHaveLength(1)
  })

  describe('extra folders', () => {
    // vi.waitFor advances fake timers on every check, so a test on the fake clock polls on setImmediate, which stays real.
    const untilImmediate = async (pred: () => boolean) => {
      for (let i = 0; i < 500 && !pred(); i++) await new Promise((r) => setImmediate(r))
      expect(pred()).toBe(true)
    }
    afterEach(() => vi.useRealTimers())

    /** The extra folders a launch names: every --add-dir but the skills folder (the first). */
    const addDirs = (args: string[]) => args.flatMap((a, i) => (a === '--add-dir' ? [args[i + 1]!] : [])).slice(1)

    it('a child launches with --add-dir per extra folder', async () => {
      const { adapter, spawned } = setup('two-turns')
      await adapter.start(cfg({ extraFolders: ['/work/a', '/work/b'] }), msg('first'))
      expect(addDirs(spawned[0]!.args)).toEqual(['/work/a', '/work/b'])
    })

    it('a change to an idle child stops it at once, with no resume first, and the next send relaunches with the new list', async () => {
      const { adapter, spawned, types, waitFor } = setup('two-turns', {}, {}, { staleGraceMs: 10 })
      await adapter.start(cfg({ extraFolders: ['/work/a'] }), msg('first'))
      await waitFor(() => types().includes('turn.completed'))
      // All the supervisor does when Chad saves a change (extraFoldersChanged): no resume until the next send.
      adapter.foldersChanged('run-1', ['/work/b'])
      // Stopped now, not at the next send: a turn Claude starts by itself in between never runs with /work/a.
      await waitFor(() => spawned[0]!.child.killed)
      await adapter.resume({ ...cfg({ extraFolders: ['/work/b'] }), nativeRef: SESSION })
      await adapter.send('run-1', msg('second'))
      expect(spawned).toHaveLength(2)
      expect(spawned[1]!.args).toContain('--resume')
      expect(addDirs(spawned[1]!.args)).toEqual(['/work/b'])
    })

    it('a change made mid-turn keeps the child for the turn, stops it as the turn ends, and the next send relaunches with the new flags', async () => {
      const { adapter, spawned, types, waitFor } = setup('two-turns', {}, {}, { staleGraceMs: 10 })
      await adapter.start(cfg({ extraFolders: ['/work/a'] }), msg('first'))
      adapter.foldersChanged('run-1', ['/work/b']) // the first turn is still running
      expect(spawned[0]!.child.killed).toBe(false)
      await waitFor(() => types().includes('turn.completed'))
      await waitFor(() => spawned[0]!.child.killed)
      await adapter.send('run-1', msg('second'))
      expect(spawned).toHaveLength(2)
      expect(spawned[1]!.args).toContain('--resume')
      expect(addDirs(spawned[1]!.args)).toEqual(['/work/b'])
    })

    it('a list that differs at the next resume relaunches an idle child on the send, though no change was announced', async () => {
      const { adapter, spawned, types, waitFor } = setup('two-turns', {}, {}, { staleGraceMs: 10 })
      await adapter.start(cfg({ extraFolders: ['/work/a'] }), msg('first'))
      await waitFor(() => types().includes('turn.completed'))
      await adapter.resume({ ...cfg({ extraFolders: ['/work/a', '/work/b'] }), nativeRef: SESSION })
      await adapter.send('run-1', msg('second'))
      expect(spawned).toHaveLength(2)
      expect(spawned[0]!.child.killed).toBe(true)
      expect(addDirs(spawned[1]!.args)).toEqual(['/work/a', '/work/b'])
    })

    it('the same folders in another order leave the child running', async () => {
      const { adapter, spawned, types, waitFor } = setup('two-turns', {}, {}, { staleGraceMs: 10 })
      await adapter.start(cfg({ extraFolders: ['/work/a', '/work/b'] }), msg('first'))
      await waitFor(() => types().includes('turn.completed'))
      await adapter.resume({ ...cfg({ extraFolders: ['/work/b', '/work/a'] }), nativeRef: SESSION })
      await adapter.send('run-1', msg('second'))
      expect(spawned).toHaveLength(1)
      expect(spawned[0]!.child.killed).toBe(false)
    })

    it('a list changed and changed back before the turn ends leaves the child running', async () => {
      // On a fake clock, so every check a changed list would get after the turn has run before the child is looked at.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      // A stop of the child starts with a read of its record's jobs (stopUnlessJobs), as the timer fires: counted.
      let reads = 0
      const pendingJobs = async () => {
        reads++
        return []
      }
      const { adapter, spawned, types } = setup('two-turns', {}, {}, { staleGraceMs: 10, pendingJobs })
      await adapter.start(cfg({ extraFolders: ['/work/a'] }), msg('first'))
      adapter.foldersChanged('run-1', ['/work/b'])
      adapter.foldersChanged('run-1', ['/work/a'])
      await untilImmediate(() => types().includes('turn.completed'))
      // Well past the stale grace a changed list's child is stopped after: no stop began.
      await vi.advanceTimersByTimeAsync(100)
      expect(reads).toBe(0)
      expect(spawned[0]!.child.killed).toBe(false)
      await adapter.send('run-1', msg('second'))
      expect(spawned).toHaveLength(1)
    })

    it('a change made while a background job runs goes to the old child, says it waits once, and relaunches after the job ends', async () => {
      const jobs: BackgroundJob[] = [{ id: 'j1', command: 'npm run watch', status: 'running' } as unknown as BackgroundJob]
      let running = true
      // Each idle check reads the record's jobs: counted, so the test waits on the checks themselves.
      let reads = 0
      const pendingJobs = async () => {
        reads++
        return running ? jobs : []
      }
      const { adapter, spawned, events, types, waitFor } = setup('two-turns', {}, {}, { staleGraceMs: 10, jobsCheckMs: 10, pendingJobs })
      await adapter.start(cfg({ extraFolders: ['/work/a'] }), msg('first'))
      await waitFor(() => types().includes('turn.completed'))
      const next = { ...cfg({ extraFolders: ['/work/b'] }), nativeRef: SESSION }
      adapter.foldersChanged('run-1', ['/work/b'])
      await adapter.resume(next)
      await adapter.send('run-1', msg('second'))
      await waitFor(() => types().filter((t) => t === 'turn.completed').length === 2)
      // The idle checks that follow (three of them, waited on) find the job still running and the notice already said.
      const before = reads
      await waitFor(() => reads >= before + 3)
      expect(spawned).toHaveLength(1)
      expect(spawned[0]!.child.killed).toBe(false)
      const notices = () => events.filter((x) => x.e.type === 'speed.standard').map((x) => x.e)
      expect(notices()).toEqual([{ type: 'speed.standard', message: FOLDERS_WAIT, temporary: true }])
      expect(FOLDERS_WAIT).toBe("Folder changes apply once this session's background jobs finish")
      running = false
      await adapter.resume(next)
      await adapter.send('run-1', msg('third'))
      expect(spawned).toHaveLength(2)
      expect(addDirs(spawned[1]!.args)).toEqual(['/work/b'])
    })

    it('removing the last folder relaunches without --add-dir for it; no session is a no-op', async () => {
      const { adapter, spawned, types, waitFor } = setup('two-turns', {}, {}, { staleGraceMs: 10 })
      adapter.foldersChanged('nope', ['/work/a'])
      await adapter.start(cfg({ extraFolders: ['/work/a'] }), msg('first'))
      await waitFor(() => types().includes('turn.completed'))
      await adapter.resume({ ...cfg(), nativeRef: SESSION })
      await adapter.send('run-1', msg('second'))
      expect(spawned).toHaveLength(2)
      expect(addDirs(spawned[1]!.args)).toEqual([])
    })
  })

  it('setEffort stops an idle child, and the next send resumes the session with the new --effort', async () => {
    const { adapter, spawned, types, waitFor } = setup('two-turns', {}, {}, { staleGraceMs: 10 })
    const effortOf = (args: string[]) => args[args.indexOf('--effort') + 1]
    await adapter.start(cfg({ model: 'claude-opus-5-5', effort: 'high' }), msg('first'))
    expect(effortOf(spawned[0]!.args)).toBe('high')
    await waitFor(() => types().includes('turn.completed'))
    adapter.setEffort('run-1', 'max')
    await waitFor(() => spawned[0]!.child.killed)
    await adapter.send('run-1', msg('second'))
    expect(spawned).toHaveLength(2)
    expect(effortOf(spawned[1]!.args)).toBe('max')
    expect(spawned[1]!.args).toContain('--resume')
  })

  it('setEffort(null), after a switch to a model with no default effort, resumes the session without --effort', async () => {
    const { adapter, spawned, types, waitFor } = setup('two-turns', {}, {}, { staleGraceMs: 10 })
    await adapter.start(cfg({ model: 'claude-opus-5-5', effort: 'high' }), msg('first'))
    expect(spawned[0]!.args).toContain('--effort')
    await waitFor(() => types().includes('turn.completed'))
    adapter.setModel('run-1', 'claude-haiku-4-5-20251001')
    adapter.setEffort('run-1', null)
    await waitFor(() => spawned[0]!.child.killed)
    await adapter.send('run-1', msg('second'))
    expect(spawned).toHaveLength(2)
    expect(spawned[1]!.args).not.toContain('--effort')
    expect(spawned[1]!.args[spawned[1]!.args.indexOf('--model') + 1]).toBe('claude-haiku-4-5-20251001')
  })

  it('a message sent right after an effort change on an idle child goes to a new child at it, within the grace', async () => {
    const { adapter, spawned, types, waitFor } = setup('two-turns', {}, {}, { staleGraceMs: 60_000 })
    const effortOf = (args: string[]) => args[args.indexOf('--effort') + 1]
    await adapter.start(cfg({ model: 'claude-opus-5-5', effort: 'high' }), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    adapter.setEffort('run-1', 'max')
    await adapter.send('run-1', msg('second'))
    expect(spawned[0]!.child.killed).toBe(true)
    expect(spawned).toHaveLength(2)
    expect(effortOf(spawned[1]!.args)).toBe('max')
  })

  it('a message sent after an effort change, while one queued in the last turn has yet to begin, stays with the old child', async () => {
    // Held right after the first result: the queued message's turn has not begun (no init yet).
    const { adapter, spawned, types, waitFor } = setup(
      'two-turns',
      { queueMidTurn: true, holdAfter: (m) => m['type'] === 'result' },
      {},
      { staleGraceMs: 60_000 },
    )
    await adapter.start(cfg({ model: 'claude-opus-5-5', effort: 'high' }), msg('first'))
    await adapter.send('run-1', msg('queued in the turn'))
    adapter.setEffort('run-1', 'max')
    await waitFor(() => types().includes('turn.completed'))
    await adapter.send('run-1', msg('third'))
    // Stopping now would lose the queued message: the child stays for the grace, as before.
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.child.killed).toBe(false)
  })

  it('a message sent after an effort change when the job record cannot be read stays with the old child', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { adapter, spawned, types, waitFor } = setup('two-turns', {}, {}, {
      staleGraceMs: 60_000,
      pendingJobs: async () => {
        throw new Error('record locked')
      },
    })
    await adapter.start(cfg({ model: 'claude-opus-5-5', effort: 'high' }), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    adapter.setEffort('run-1', 'max')
    await adapter.send('run-1', msg('second'))
    // A job it could not see may be running: never stopped on a send, the idle path decides later.
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.child.killed).toBe(false)
    warn.mockRestore()
  })

  it('a message sent after an effort change while a background job runs stays with the old child and says it waits', async () => {
    const jobs: BackgroundJob[] = [{ id: 'j1', command: 'npm run watch', status: 'running' } as unknown as BackgroundJob]
    const { adapter, spawned, events, types, waitFor } = setup('two-turns', {}, {}, { staleGraceMs: 60_000, pendingJobs: async () => jobs })
    await adapter.start(cfg({ model: 'claude-opus-5-5', effort: 'high' }), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    adapter.setEffort('run-1', 'max')
    await adapter.send('run-1', msg('second'))
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.child.killed).toBe(false)
    expect(events.filter((x) => x.e.type === 'speed.standard').map((x) => x.e)).toEqual([{ type: 'speed.standard', message: SPEED_WAITS, temporary: true }])
  })

  it('withholds a guarded send until Claude can replace the child running at the previous effort', async () => {
    const job = { id: 'j1', command: 'npm run watch', status: 'running' } as unknown as BackgroundJob
    const jobs = [job]
    const { adapter, child, spawned, types, waitFor } = setup('two-turns', {}, {}, { pendingJobs: async () => jobs })
    await adapter.start(cfg({ model: 'claude-opus-5-5', effort: 'high' }), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    adapter.setEffort('run-1', 'max')

    const beforeWrite = vi.fn()
    const message = { ...msg('guarded check'), beforeWrite }
    await expect(adapter.send('run-1', message)).rejects.toThrow(DeliveryCancelledError)
    expect(beforeWrite).not.toHaveBeenCalled()
    expect(child().received.filter((line) => line['type'] === 'user')).toHaveLength(1)
    expect(child().killed).toBe(false)

    jobs.length = 0
    await adapter.send('run-1', message)
    expect(beforeWrite).toHaveBeenCalledOnce()
    expect(child().killed).toBe(true)
    expect(spawned).toHaveLength(2)
    const args = spawned[1]!.args
    expect(args[args.indexOf('--effort') + 1]).toBe('max')
    expect(spawned[1]!.child.received.filter((line) => line['type'] === 'user')).toHaveLength(1)
  })

  it('an effort changed mid-turn says it waits, keeps the child for the turn, and stops it as the turn ends', async () => {
    const { adapter, spawned, events, types, waitFor } = setup('two-turns', {}, {}, { staleGraceMs: 10 })
    await adapter.start(cfg({ model: 'claude-opus-5-5', effort: 'high' }), msg('first'))
    adapter.setEffort('run-1', 'low') // the first turn is still running
    expect(spawned[0]!.child.killed).toBe(false)
    expect(events.filter((x) => x.e.type === 'speed.standard').map((x) => x.e)).toEqual([{ type: 'speed.standard', message: SPEED_WAITS, temporary: true }])
    await waitFor(() => types().includes('turn.completed'))
    await waitFor(() => spawned[0]!.child.killed)
  })

  it('an effort changed and changed back leaves the child running; with no session it is a no-op', async () => {
    const { adapter, spawned, types, waitFor } = setup('two-turns', {}, {}, { staleGraceMs: 10 })
    adapter.setEffort('nope', 'max')
    await adapter.start(cfg({ model: 'claude-opus-5-5', effort: 'high' }), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    adapter.setEffort('run-1', 'max')
    adapter.setEffort('run-1', 'high')
    await new Promise((r) => setTimeout(r, 50))
    expect(spawned[0]!.child.killed).toBe(false)
    await adapter.send('run-1', msg('second'))
    expect(spawned).toHaveLength(1)
  })

  it('setModel stops an idle child, and the next send resumes the same session with the new --model', async () => {
    const { adapter, spawned, types, waitFor } = setup('two-turns', {}, {}, { staleGraceMs: 10 })
    const modelOf = (args: string[]) => args[args.indexOf('--model') + 1]
    await adapter.start(cfg({ model: 'claude-opus-5-5', effort: 'high' }), msg('first'))
    expect(modelOf(spawned[0]!.args)).toBe('claude-opus-5-5')
    await waitFor(() => types().includes('turn.completed'))
    adapter.setModel('run-1', 'claude-sonnet-5-5')
    await waitFor(() => spawned[0]!.child.killed)
    await adapter.send('run-1', msg('second'))
    expect(spawned).toHaveLength(2)
    expect(modelOf(spawned[1]!.args)).toBe('claude-sonnet-5-5')
    // The same session, resumed: the conversation goes on, on the new model, at the effort it had.
    expect(spawned[1]!.args[spawned[1]!.args.indexOf('--resume') + 1]).toBe(SESSION)
    expect(spawned[1]!.args[spawned[1]!.args.indexOf('--effort') + 1]).toBe('high')
  })

  it('a model switched mid-turn says it waits, keeps the child for the turn, and stops it as the turn ends; back again keeps it', async () => {
    const { adapter, spawned, events, types, waitFor } = setup('two-turns', {}, {}, { staleGraceMs: 10 })
    adapter.setModel('nope', 'claude-haiku-5-5') // no session: a no-op
    await adapter.start(cfg({ model: 'claude-opus-5-5' }), msg('first'))
    adapter.setModel('run-1', 'claude-haiku-5-5') // the first turn is still running
    expect(spawned[0]!.child.killed).toBe(false)
    expect(events.filter((x) => x.e.type === 'speed.standard').map((x) => x.e)).toEqual([{ type: 'speed.standard', message: SPEED_WAITS, temporary: true }])
    await waitFor(() => types().includes('turn.completed'))
    await waitFor(() => spawned[0]!.child.killed)

    const back = setup('two-turns', {}, {}, { staleGraceMs: 10 })
    await back.adapter.start(cfg({ model: 'claude-opus-5-5' }), msg('first'))
    await back.waitFor(() => back.types().includes('turn.completed'))
    back.adapter.setModel('run-1', 'claude-haiku-5-5')
    back.adapter.setModel('run-1', 'claude-opus-5-5')
    await new Promise((r) => setTimeout(r, 50))
    expect(back.spawned[0]!.child.killed).toBe(false)
  })

  it('a child launched standard that reports fast mode off is not taken as a refusal of a speed picked since', async () => {
    const off = loadClaudeFixture('two-turns').map((l) => (l['subtype'] === 'init' ? { ...l, fast_mode_state: 'off' } : l))
    const events: NormalizedEvent[] = []
    const adapter = new ClaudeAdapter({
      injectSkills: noSkills,
      pendingJobs: async () => [], binPath: '/fake/claude', env: {}, newSessionId: () => SESSION,
      spawn: () => new FakeClaude(off, {}),
    })
    adapter.onEvent((_r, e) => events.push(e))
    await adapter.start(cfg({ model: 'claude-opus-5-5' }), msg('first'))
    adapter.setFast('run-1', true)
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn.completed')).toBe(true), { timeout: 10_000 })
    expect(events.some((e) => e.type === 'speed.standard' && e.message === FAST_DECLINED)).toBe(false)
  })

  it('resume is a no-op while the process is live', async () => {
    const { adapter, spawned } = setup('simple')
    const { nativeRef } = await adapter.start(cfg(), msg('hi'))
    await adapter.resume({ ...cfg(), nativeRef })
    expect(spawned).toHaveLength(1)
  })

  it('acceptForSession on Write adds an Edit rule for that exact path; the same path is not asked again, another is', async () => {
    const { adapter, child, events, types, waitFor } = setup('approval-session', {}, { ORBIT_FORCE_PROMPTS: '1' })
    await adapter.start(cfg(), msg('create a.txt'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const { id, request } = fixtureRequest('approval-session')
    const path = (request['input'] as Json)['file_path'] as string
    await adapter.answer('run-1', id, { kind: 'approval', decision: 'acceptForSession' })
    expect((child().controlResponses(id)[0]!['response'] as Json)['response']).toEqual({
      behavior: 'allow',
      updatedInput: request['input'],
      updatedPermissions: [
        { type: 'addRules', rules: [{ toolName: 'Edit', ruleContent: `/${path}` }], behavior: 'allow', destination: 'session' },
      ],
    })
    // The recorded suggestion (setMode acceptEdits) is never forwarded.
    expect(JSON.stringify(child().received)).not.toContain('setMode')
    await waitFor(() => types().includes('turn.completed'))
    await adapter.send('run-1', msg('overwrite a.txt'))
    await waitFor(() => types().filter((t) => t === 'turn.completed').length === 2)
    expect(events.filter((x) => x.e.type === 'request.opened')).toHaveLength(1)
    await adapter.send('run-1', msg('create b.txt'))
    await waitFor(() => events.filter((x) => x.e.type === 'request.opened').length === 2)
    const second = events.filter((x) => x.e.type === 'request.opened')[1]!.e as { prompt: { input: Json } }
    expect(second.prompt.input['file_path']).not.toBe(path)
  })

  it('remembers only the displayed project rule, excluding mode changes and directory suggestions', async () => {
    const { adapter, child, events, waitFor } = setup('approval-session-bash', {}, { ORBIT_FORCE_PROMPTS: '1' })
    await adapter.start(cfg(), msg('touch one.txt'))
    const opened = () => events.flatMap(({ e }) => e.type === 'request.opened' ? [e] : [])[0]
    await waitFor(() => !!opened())
    const { always } = opened()!.prompt as { always: { scope: string; generation: string } }
    expect(always.scope).toEqual('Bash(touch one.txt) in this project (local settings)')
    const { id } = fixtureRequest('approval-session-bash')
    await expect(adapter.answer('run-1', id, { kind: 'approval', decision: 'acceptAlways', generation: 'old' })).rejects.toThrow('changed')
    await adapter.answer('run-1', id, { kind: 'approval', decision: 'acceptAlways', generation: always.generation })
    const body = (child().controlResponses(id)[0]!['response'] as Json)['response'] as Json
    expect(body.updatedPermissions).toEqual([
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'touch one.txt' }], behavior: 'allow', destination: 'localSettings' },
    ])
  })

  it('acceptForSession on Bash pins the exact command; a different command is asked again', async () => {
    const { adapter, child, events, types, waitFor } = setup('approval-session-bash', {}, { ORBIT_FORCE_PROMPTS: '1' })
    await adapter.start(cfg(), msg('touch one.txt'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const { id } = fixtureRequest('approval-session-bash')
    await adapter.answer('run-1', id, { kind: 'approval', decision: 'acceptForSession' })
    const body = (child().controlResponses(id)[0]!['response'] as Json)['response'] as Json
    expect(body['updatedPermissions']).toEqual([
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'touch one.txt' }], behavior: 'allow', destination: 'session' },
    ])
    await waitFor(() => types().includes('turn.completed'))
    await adapter.send('run-1', msg('touch one.txt again'))
    await waitFor(() => types().filter((t) => t === 'turn.completed').length === 2)
    expect(events.filter((x) => x.e.type === 'request.opened')).toHaveLength(1)
    await adapter.send('run-1', msg('touch two.txt'))
    await waitFor(() => events.filter((x) => x.e.type === 'request.opened').length === 2)
    const second = events.filter((x) => x.e.type === 'request.opened')[1]!.e as { prompt: { input: Json } }
    expect(second.prompt.input['command']).toBe('touch two.txt')
  })

  it('a Read of exactly a file this session was sent by path is allowed with no card; any other file still asks', async () => {
    const { adapter, child, events, waitFor } = setup('simple', { holdAfter: (m) => m['type'] === 'system' })
    const sent = '/orbit/attachments/0b0c9a1e-4d6b-4b8a-9f00-000000000000.csv'
    const later = '/orbit/attachments/1b0c9a1e-4d6b-4b8a-9f00-000000000000.log'
    // Another session's attachment, in the same folder.
    const other = '/orbit/attachments/2b0c9a1e-4d6b-4b8a-9f00-000000000000.csv'
    await adapter.start(cfg(), { text: 'Read it', images: [{ path: sent, mediaType: 'text/csv', name: 'q3.csv' }] })
    await waitFor(() => events.some((x) => x.e.type === 'turn.started'))
    const read = (id: string, file_path: string, tool_name = 'Read') =>
      child().emitLine({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name, input: { file_path } } })
    read('r-sent', sent)
    await waitFor(() => child().controlResponses('r-sent').length === 1)
    expect((child().controlResponses('r-sent')[0]!['response'] as Json)['response']).toEqual({ behavior: 'allow', updatedInput: { file_path: sent } })
    // A file sent later in the session is allowed the same way.
    await adapter.send('run-1', { text: '', images: [{ path: later, mediaType: 'text/plain', name: 'run.log' }] })
    read('r-later', later)
    await waitFor(() => child().controlResponses('r-later').length === 1)
    expect(events.filter((x) => x.e.type === 'request.opened')).toHaveLength(0)
    // Not sent to this session, or not a Read of it (an edit, or Grep), or a path that only starts the same: a card.
    read('r-other', other)
    read('r-edit', sent, 'Edit')
    read('r-prefix', `${sent}.bak`)
    await waitFor(() => events.filter((x) => x.e.type === 'request.opened').length === 3)
    expect(events.filter((x) => x.e.type === 'request.opened').map((x) => (x.e as { providerRequestId: string }).providerRequestId)).toEqual([
      'r-other',
      'r-edit',
      'r-prefix',
    ])
    expect(child().controlResponses('r-other')).toEqual([])
  })

  it('acceptForSession on a tool with no safe scope is a single accept with no rule', async () => {
    const { adapter, child, events, waitFor } = setup('simple', { holdAfter: (m) => m['type'] === 'system' })
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => events.some((x) => x.e.type === 'turn.started'))
    const input = { server: 'x', arg: 1 }
    child().emitLine({ type: 'control_request', request_id: 'mcp-1', request: { subtype: 'can_use_tool', tool_name: 'mcp__x__do', input } })
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    await adapter.answer('run-1', 'mcp-1', { kind: 'approval', decision: 'acceptForSession' })
    expect((child().controlResponses('mcp-1')[0]!['response'] as Json)['response']).toEqual({ behavior: 'allow', updatedInput: input })
  })

  it('interrupt is best effort: a missing ack resolves, logs, and the turn stays abandoned', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { adapter, child, types, waitFor, heldMidTurn } = setup(
      'interrupt',
      { holdAfter: (m) => m['type'] === 'assistant' },
      {},
      { controlTimeoutMs: 30 },
    )
    await adapter.start(cfg(), msg('Write a 600 word essay about orbits.'))
    await waitFor(heldMidTurn)
    child().ackInterrupts = false
    expect((await adapter.interrupt('run-1'))?.shortfall).toBeUndefined()
    expect(child().controlRequests('interrupt')).toHaveLength(1)
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/interrupt for run run-1 not acknowledged/))
    child().release()
    await waitFor(() => !child().turnActive)
    await new Promise((r) => setTimeout(r, 50))
    expect(types()).toEqual(['run.started', 'turn.started'])
  })

  it('start twice for one run rejects and keeps the first child', async () => {
    const { adapter, spawned, child } = setup('simple', { holdAfter: (m) => m['type'] === 'system' })
    await adapter.start(cfg(), msg('hi'))
    await expect(adapter.start(cfg(), msg('again'))).rejects.toThrow(/run-1 already has a session/)
    expect(spawned).toHaveLength(1)
    expect(child().killed).toBe(false)
    expect(child().userMessages).toHaveLength(1)
  })

  it('send for an unknown run rejects instead of starting a process', async () => {
    const { adapter, spawned } = setup('simple')
    await expect(adapter.send('nope', msg('hi'))).rejects.toThrow(/nope/)
    expect(spawned).toHaveLength(0)
  })

  it('request.opened carries a null session scope for tools without a safe scope', async () => {
    const { adapter, events, waitFor } = setup('question')
    await adapter.start(cfg(), msg('ask me'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const opened = events.find((x) => x.e.type === 'request.opened')!.e as { prompt: Json }
    expect(opened.prompt['sessionScope']).toBeNull()
  })

  it('an unknown approval decision rejects without responding', async () => {
    const { adapter, child, events, waitFor } = setup('approval')
    await adapter.start(cfg(), msg('write the file'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const { id } = fixtureRequest('approval')
    await expect(adapter.answer('run-1', id, { kind: 'approval', decision: 'bogus' } as never)).rejects.toThrow(/unknown decision/)
    expect(child().controlResponses(id)).toEqual([])
  })

  it('answer for a request the CLI cancelled rejects with RequestGoneError', async () => {
    const { adapter, child, events, waitFor } = setup('approval')
    await adapter.start(cfg(), msg('write the file'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const { id } = fixtureRequest('approval')
    child().emitLine({ type: 'control_cancel_request', request_id: id })
    await waitFor(() => events.some((x) => x.e.type === 'request.closed'))
    await expect(adapter.answer('run-1', id, { kind: 'approval', decision: 'accept' })).rejects.toBeInstanceOf(RequestGoneError)
    expect(child().controlResponses(id)).toHaveLength(0)
  })

  it('AskUserQuestion answered with Other text sends the typed text as the answer', async () => {
    const { adapter, child, events, waitFor } = setup('question')
    await adapter.start(cfg(), msg('ask me'))
    await waitFor(() => events.some((x) => x.e.type === 'request.opened'))
    const { id, request } = fixtureRequest('question')
    const input = request['input'] as { questions: { question: string }[] }
    const q = input.questions[0]!
    await adapter.answer('run-1', id, { kind: 'question', answers: { [q.question]: 'Neither, fix the tests first' } })
    const body = (child().controlResponses(id)[0]!['response'] as Json)['response'] as Json
    expect(body['updatedInput']).toEqual({ ...input, answers: { [q.question]: 'Neither, fix the tests first' } })
  })
})

describe('ClaudeAdapter images', () => {
  // A 1x1 PNG and a few JPEG bytes, as saved under the attachments folder.
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')
  const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
  let dir: string
  let images: StoredAttachment[]
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orbit-claude-img-'))
    writeFileSync(join(dir, 'a.png'), PNG)
    writeFileSync(join(dir, 'b.jpg'), JPG)
    images = [
      { path: join(dir, 'a.png'), mediaType: 'image/png' },
      { path: join(dir, 'b.jpg'), mediaType: 'image/jpeg' },
    ]
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const blocks = [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: JPG.toString('base64') } },
  ]

  it('userMessage is the text alone without images, else image blocks first and the text block last', () => {
    expect(userMessage('Hi')).toEqual({ type: 'user', message: { role: 'user', content: 'Hi' } })
    const att = [{ mediaType: 'image/png' as const, data: 'AAAA' }]
    expect(userMessage('What is this?', att)).toEqual({
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          { type: 'text', text: 'What is this?' },
        ],
      },
    })
    // An image-only message has no text block.
    expect(userMessage('', att).message.content).toEqual([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }])
  })

  it('userMessage sends a PDF as a document block titled with its file name, in the order attached', () => {
    const pdf = { mediaType: 'application/pdf' as const, data: 'JVBERi0=', name: 'Q3 report.pdf' }
    expect(userMessage('Summarize', [pdf, { mediaType: 'image/png', data: 'AAAA' }]).message.content).toEqual([
      { type: 'document', title: 'Q3 report.pdf', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      { type: 'text', text: 'Summarize' },
    ])
    // A PDF-only message has no text block.
    expect(userMessage('', [pdf]).message.content).toEqual([
      { type: 'document', title: 'Q3 report.pdf', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } },
    ])
  })

  it('start and send write the saved images read from disk as content blocks before the text', async () => {
    const { adapter, child, waitFor, types } = setup('two-turns')
    await adapter.start(cfg(), { text: 'What is in these?', images: images })
    expect(child().userMessages[0]).toEqual({ type: 'user', message: { role: 'user', content: [...blocks, { type: 'text', text: 'What is in these?' }] } })
    await waitFor(() => types().includes('turn.completed'))
    await adapter.send('run-1', { text: '', images: [images[1]!] })
    expect(child().userMessages[1]).toEqual({ type: 'user', message: { role: 'user', content: [blocks[1]] } })
  })

  it('an image that cannot be read refuses the start before anything spawns, and a send before anything is written', async () => {
    const { adapter, spawned, child, waitFor, types } = setup('two-turns')
    const missing = [{ path: join(dir, 'gone.png'), mediaType: 'image/png' as const }]
    await expect(adapter.start(cfg(), { text: 'Look', images: missing })).rejects.toThrow('An attached file could not be read')
    expect(spawned).toHaveLength(0)
    await adapter.start(cfg(), msg('Look'))
    await waitFor(() => types().includes('turn.completed'))
    await expect(adapter.send('run-1', { text: 'Again', images: missing })).rejects.toThrow('An attached file could not be read')
    expect(child().userMessages).toHaveLength(1)
  })

  it('a saved PDF goes as a document block read from disk, titled with the name it was attached under', async () => {
    const PDF = Buffer.from('%PDF-1.4\n%%EOF\n')
    writeFileSync(join(dir, 'c.pdf'), PDF)
    const { adapter, child } = setup('two-turns')
    await adapter.start(cfg(), { text: 'Read this', images: [{ path: join(dir, 'c.pdf'), mediaType: 'application/pdf', name: 'Q3 report.pdf' }] })
    expect(child().userMessages[0]).toEqual({
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'document', title: 'Q3 report.pdf', source: { type: 'base64', media_type: 'application/pdf', data: PDF.toString('base64') } },
          { type: 'text', text: 'Read this' },
        ],
      },
    })
  })

  it('any other file goes as a line naming its saved path after the text, never inline and never read; images and PDFs stay inline', async () => {
    const PDF = Buffer.from('%PDF-1.4\n%%EOF\n')
    writeFileSync(join(dir, 'f.pdf'), PDF)
    // Not on disk: Claude reads it by path, so Orbit does not.
    const csv = { path: '/orbit/attachments/0b0c9a1e-4d6b-4b8a-9f00-000000000000.csv', mediaType: 'text/csv', name: 'q3.csv' }
    const svg = { path: '/orbit/attachments/1b0c9a1e-4d6b-4b8a-9f00-000000000000.svg', mediaType: 'image/svg+xml', name: 'logo.svg' }
    const lines = `Attached file "q3.csv": ${csv.path}\nAttached file "logo.svg": ${svg.path}`
    const { adapter, child, waitFor, types } = setup('two-turns')
    await adapter.start(cfg(), { text: 'Compare', images: [csv, { path: join(dir, 'f.pdf'), mediaType: 'application/pdf', name: 'f.pdf' }, svg] })
    expect(child().userMessages[0]).toEqual({
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'document', title: 'f.pdf', source: { type: 'base64', media_type: 'application/pdf', data: PDF.toString('base64') } },
          { type: 'text', text: `Compare\n\n${lines}` },
        ],
      },
    })
    await waitFor(() => types().includes('turn.completed'))
    // Files alone: the message is their lines, as plain text.
    await adapter.send('run-1', { text: '', images: [csv] })
    expect(child().userMessages[1]).toEqual({ type: 'user', message: { role: 'user', content: `Attached file "q3.csv": ${csv.path}` } })
  })

  it('refuses a message whose files together pass 10 MB, whatever path joined them, before anything is written', async () => {
    // Two 6 MB files saved by two held replies joined into one: each fine alone, too long one transcript line together.
    for (const n of ['d.pdf', 'e.pdf']) writeFileSync(join(dir, n), Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(6 * 1024 * 1024)]))
    const big = ['d.pdf', 'e.pdf'].map((n) => ({ path: join(dir, n), mediaType: 'application/pdf' as const, name: n }))
    const { adapter, spawned, child, waitFor, types } = setup('two-turns')
    await expect(adapter.start(cfg(), { text: 'Read these', images: big })).rejects.toThrow(FILES_TOO_LARGE)
    expect(spawned).toHaveLength(0)
    await adapter.start(cfg(), { text: 'Read one', images: [big[0]!] })
    await waitFor(() => types().includes('turn.completed'))
    await expect(adapter.send('run-1', { text: 'And both', images: big })).rejects.toThrow(FILES_TOO_LARGE)
    expect(child().userMessages).toHaveLength(1)
  })
})

describe('ClaudeAdapter skills and commands', { timeout: 30_000 }, () => {
  afterEach(() => vi.useRealTimers())
  const INJECTED = '/orbit-test/skills/claude/k'
  /** An injector that records the folders it was asked for, as the real one would refresh them. */
  const injector = () => {
    const folders: string[] = []
    return { folders, injectSkills: async (folder: string) => (folders.push(folder), { dir: INJECTED, skills: [] }) }
  }
  const addDirOf = (args: string[]) => (args.includes('--add-dir') ? args[args.indexOf('--add-dir') + 1] : undefined)

  it('spawn refreshes the injection folder and passes it', async () => {
    const inject = injector()
    const { adapter, spawned, child, types, waitFor } = setup('two-turns', {}, {}, { injectSkills: inject.injectSkills })
    await adapter.start(cfg(), msg('first'))
    expect(inject.folders).toEqual(['/tmp/orbit-test-folder'])
    expect(addDirOf(spawned[0]!.args)).toBe(INJECTED)
    await waitFor(() => types().includes('turn.completed'))
    // A resume in a new child (its last one exited) refreshes the folder again and passes it.
    const closed = new Promise((r) => child().once('close', r))
    child().die(0)
    await closed
    await adapter.send('run-1', msg('second'))
    expect(inject.folders).toEqual(['/tmp/orbit-test-folder', '/tmp/orbit-test-folder'])
    expect(spawned).toHaveLength(2)
    expect(addDirOf(spawned[1]!.args)).toBe(INJECTED)
  })

  it('a tool-less run gets no injection', async () => {
    const inject = injector()
    const { adapter, spawned, types, waitFor } = setup('two-turns', {}, {}, { injectSkills: inject.injectSkills })
    await adapter.start(cfg({ tools: 'none' }), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    await adapter.send('run-1', msg('second'))
    expect(inject.folders).toEqual([])
    expect(spawned[0]!.args).not.toContain('--add-dir')
  })

  it('each send refreshes the injection folder', async () => {
    const inject = injector()
    const { adapter, spawned, types, waitFor } = setup('two-turns', {}, {}, { injectSkills: inject.injectSkills })
    await adapter.start(cfg(), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    await adapter.send('run-1', msg('second'))
    expect(inject.folders).toEqual(['/tmp/orbit-test-folder', '/tmp/orbit-test-folder'])
    expect(spawned).toHaveLength(1)
  })

  it('a failed injection fails the start and the send, writing nothing', async () => {
    let fail = true
    const injectSkills = async () => {
      if (fail) throw new Error('disk full')
      return { dir: INJECTED, skills: [] }
    }
    const { adapter, spawned, child, types, waitFor } = setup('two-turns', {}, {}, { injectSkills })
    await expect(adapter.start(cfg(), msg('first'))).rejects.toThrow('disk full')
    expect(spawned).toHaveLength(0)
    fail = false
    await adapter.start(cfg(), msg('first'))
    await waitFor(() => types().includes('turn.completed'))
    fail = true
    await expect(adapter.send('run-1', msg('second'))).rejects.toThrow('disk full')
    expect(child().userMessages).toHaveLength(1)
  })

  describe('a skill made mid-session', () => {
    const dir = '/orbit-test/skills/claude/k'
    /** The skills the injection folder holds now, as refreshInjection reports them. */
    let skills: { name: string; dir: string }[]
    beforeEach(() => {
      skills = []
      link('alpha')
    })
    /** A skill made in another provider's folder: the next refresh injects it. */
    function link(name: string) {
      skills.push({ name, dir: `/orbit-test/sources/${name}` })
    }
    const injectSkills = async () => ({ dir, skills: [...skills] })
    const reloads = (c: FakeClaude) => c.controlRequests('reload_skills').length

    it('reaches the next turn: a send reloads the skills first when the injected set changed, and only then', async () => {
      const { adapter, spawned, child, types, waitFor } = setup('two-turns', {}, {}, { injectSkills })
      await adapter.start(cfg(), msg('first'))
      await waitFor(() => types().includes('turn.completed'))
      link('beta')
      await adapter.send('run-1', msg('second'))
      expect(reloads(child())).toBe(1)
      const order = child().received.map((m) => (m['type'] === 'user' ? 'user' : (m['request'] as Json | undefined)?.['subtype']))
      expect(order.slice(-2)).toEqual(['reload_skills', 'user'])
      await waitFor(() => types().filter((t) => t === 'turn.completed').length === 2)
      // Unchanged since that reload: nothing more, and the turn is the thread's as usual (no command or line of its own).
      await adapter.send('run-1', msg('third'))
      expect(reloads(child())).toBe(1)
      expect(spawned).toHaveLength(1)
      expect(types().filter((t) => t === 'message').length).toBe(2)
    })

    it('a send with no change since the child started reloads nothing', async () => {
      const { adapter, child, types, waitFor } = setup('two-turns', {}, {}, { injectSkills })
      await adapter.start(cfg(), msg('first'))
      await waitFor(() => types().includes('turn.completed'))
      await adapter.send('run-1', msg('second'))
      expect(reloads(child())).toBe(0)
    })

    it.each([
      ['does not acknowledge', 'ignore', /^Claude Code 2\.1\.319 could not reload the skills changed in \/tmp\/orbit-test-folder: claude did not acknowledge reload_skills/],
      ['refuses', 'refuse', /^Claude Code 2\.1\.319 could not reload the skills changed in \/tmp\/orbit-test-folder: reload_skills failed$/],
    ] as const)('a reload the CLI %s fails the send, naming the CLI, writing nothing', async (_what, reloads, reason) => {
      const { adapter, child, types, waitFor } = setup('two-turns', {}, {}, { injectSkills, controlTimeoutMs: 60_000, cliVersion: async () => '2.1.319' })
      await adapter.start(cfg(), msg('first'))
      await waitFor(() => types().includes('turn.completed'))
      child().reloads = reloads
      link('beta')
      // The control deadline is frozen: a refusal answers at once; an unanswered reload fails once its time is up.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const sending = expect(adapter.send('run-1', msg('second'))).rejects.toThrow(reason)
      await waitFor(() => child().controlRequests('reload_skills').length === 1)
      if (reloads === 'ignore') await vi.advanceTimersByTimeAsync(60_000)
      await sending
      vi.useRealTimers()
      expect(child().userMessages).toHaveLength(1)
    })
  })

  /** A child that answers initialize with these commands and holds there, then runs one turn whose init lists `terminal`. */
  function withCommands(commands: Json[], terminal: string[], turnExtra: Json[] = []) {
    const lines: Json[] = [
      { type: 'control_response', response: { subtype: 'success', request_id: 'init', response: { commands } } },
      { type: 'system', subtype: 'init', session_id: 's', terminal_slash_commands: terminal },
      ...turnExtra,
      { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's' },
    ]
    return setup(lines, { holdAfter: (m) => m['type'] === 'control_response', queueMidTurn: true })
  }
  const reported = (adapter: ClaudeAdapter) => vi.waitFor(async () => expect(await adapter.commands('run-1')).not.toBeNull(), { timeout: 10_000 })

  it("commands returns the initialize response's commands, terminal-only ones marked", async () => {
    const commands = [
      { name: 'probe-alpha', description: 'x (project)' },
      { name: 'probe-beta', description: 'y (user)' },
      { name: 'clear', description: 'c' },
    ]
    const { adapter, child, types, waitFor } = withCommands(commands, ['clear'])
    await adapter.start(cfg(), msg('first'))
    await reported(adapter)
    // Before the first system/init: none marked terminal.
    await expect(adapter.commands('run-1')).resolves.toEqual([
      { name: 'probe-alpha', description: 'x', scope: 'project' },
      { name: 'probe-beta', description: 'y', scope: 'user' },
      { name: 'clear', description: 'c' },
    ])
    child().release()
    await waitFor(() => types().includes('turn.completed'))
    await expect(adapter.commands('run-1')).resolves.toEqual([
      { name: 'probe-alpha', description: 'x', scope: 'project', terminal: false },
      { name: 'probe-beta', description: 'y', scope: 'user', terminal: false },
      { name: 'clear', description: 'c', terminal: true },
    ])
  })

  it('an init that lists no terminal-only command says so: every command marked not terminal-only (M6)', async () => {
    const { adapter, child, types, waitFor } = withCommands([{ name: 'config', description: 'c' }], [])
    await adapter.start(cfg(), msg('first'))
    await reported(adapter)
    await expect(adapter.commands('run-1')).resolves.toEqual([{ name: 'config', description: 'c' }])
    child().release()
    await waitFor(() => types().includes('turn.completed'))
    await expect(adapter.commands('run-1')).resolves.toStrictEqual([{ name: 'config', description: 'c', terminal: false }])
  })

  it("commands keeps where the CLI says a command comes from, so only its own are kept as built-ins (S6)", async () => {
    const commands = [
      { name: 'deploy', description: 'x (project)' },
      { name: 'mine', description: 'y (user)' },
      { name: 'flow', description: 'w (dynamic workflow)' },
      { name: 'synced', description: 's (claude.ai sync)' },
      { name: 'commit-commands:commit', description: '(commit-commands) Create a git commit' },
      { name: 'anthropic-skills:docs', description: 'Docs (claude.ai sync)' },
      { name: 'mcp__srv__prompt', description: 'An MCP prompt' },
      { name: 'fast', description: 'Toggle fast mode (Opus 5.5)' },
    ]
    const { adapter } = withCommands(commands, [])
    await adapter.start(cfg(), msg('first'))
    await reported(adapter)
    await expect(adapter.commands('run-1')).resolves.toEqual([
      { name: 'deploy', description: 'x', scope: 'project' },
      { name: 'mine', description: 'y', scope: 'user' },
      { name: 'flow', description: 'w (dynamic workflow)', scope: 'dynamic workflow' },
      { name: 'synced', description: 's (claude.ai sync)', scope: 'claude.ai sync' },
      { name: 'commit-commands:commit', description: '(commit-commands) Create a git commit', scope: 'plugin' },
      // A synced skill's label wins over its plugin-style name.
      { name: 'anthropic-skills:docs', description: 'Docs (claude.ai sync)', scope: 'claude.ai sync' },
      { name: 'mcp__srv__prompt', description: 'An MCP prompt', scope: 'mcp' },
      { name: 'fast', description: 'Toggle fast mode (Opus 5.5)' },
    ])
  })

  it('a commands_changed report replaces the commands', async () => {
    const changed = { type: 'system', subtype: 'commands_changed', commands: [{ name: 'probe-gamma', description: 'z (project)', argumentHint: '' }] }
    const { adapter, child, types, waitFor } = withCommands([{ name: 'probe-alpha', description: 'x (project)' }], [], [changed])
    await adapter.start(cfg(), msg('first'))
    await reported(adapter)
    child().release()
    await waitFor(() => types().includes('turn.completed'))
    await expect(adapter.commands('run-1')).resolves.toEqual([{ name: 'probe-gamma', description: 'z', scope: 'project', terminal: false }])
  })

  it('commands is null with no live child', async () => {
    const { adapter, types } = withCommands([{ name: 'probe-alpha', description: 'x' }], [])
    await expect(adapter.commands('run-1')).resolves.toBeNull()
    await adapter.start(cfg(), msg('first'))
    await reported(adapter)
    await adapter.stop('run-1')
    await expect(adapter.commands('run-1')).resolves.toBeNull()
    expect(types()).not.toContain('run.failed')
  })
})

describe('ClaudeAdapter.hasRecord', () => {
  it('is true only once a transcript for the session id is in a project folder', async () => {
    const projects = mkdtempSync(join(tmpdir(), 'orbit-claude-projects-'))
    try {
      const { adapter } = setup([], {}, { CLAUDE_PROJECTS_DIR: projects })
      const id = 'a717fc75-529f-4dd1-8956-63a31a62a8de'
      expect(await adapter.hasRecord(id)).toBe(false)
      mkdirSync(join(projects, '-Users-someone-repo'))
      expect(await adapter.hasRecord(id)).toBe(false)
      writeFileSync(join(projects, '-Users-someone-repo', `${id}.jsonl`), '{}\n')
      expect(await adapter.hasRecord(id)).toBe(true)
      expect(await adapter.hasRecord('0f0f0f0f-0000-4000-8000-000000000000')).toBe(false)
    } finally {
      rmSync(projects, { recursive: true, force: true })
    }
  })
})
