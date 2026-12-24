/**
 * Live: each real CLI, run through Orbit's adapter with the session tools on, calls `start_side_session` when asked,
 * through the real relay and socket. The tools here only record the call and answer as Orbit would, so no
 * second session starts. Fresh temp folders, the temp data root (tests/live/setup.ts), the cheapest models.
 *
 * Only an approval of Orbit's own tool is allowed; any other request is declined and fails the test.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PortableAgents } from '../../src/main/portableAgents'
import { reviewer, testReviewer } from '../../src/main/reviewer'
import { createHousekeeper } from '../../src/main/housekeeping'
import { REVIEWER } from '../../src/shared/portableAgents'
import { ClaudeAdapter } from '../../src/main/providers/claude/adapter'
import { CodexAdapter } from '../../src/main/providers/codex/adapter'
import type { ModelListResponse } from '../../src/main/providers/codex/protocol/v2/ModelListResponse'
import { readCodexServerRecord, stopCodexServer } from '../../src/main/providers/codex/server'
import { stopCodexWatcher } from '../../src/main/providers/codex/watcher'
import { GeminiAdapter } from '../../src/main/providers/gemini/adapter'
import type { ProviderAdapter } from '../../src/main/providers/types'
import { macOSBlocks } from '../../src/main/folderGrant'
import { dbPath } from '../../src/main/paths'
import { FakeAdapter } from '../../src/main/providers/fake'
import { type SessionsDeps, startSession } from '../../src/main/sessions'
import { SessionToolsServer } from '../../src/main/sessionTools/server'
import { sessionToolHandlers } from '../../src/main/sessionTools/tools'
import { TurnWaits } from '../../src/main/sessionTools/waits'
import { openDb } from '../../src/main/store/db'
import { getRun } from '../../src/main/store/runs'
import { RunSupervisor } from '../../src/main/supervisor'
import { DEFAULT_MODEL } from '../../src/shared/models'
import { discoveryAnswer } from '../../src/main/sessionTools/capabilities'
import { INSTRUCTIONS } from '../../src/main/sessionTools/mcp'
import type { NormalizedEvent, RequestAnswer } from '../../src/shared/types'

const MARK = 'PROBE-5521'
const ASK = `Call the start_side_session tool from the orbit MCP server exactly once, with the prompt "${MARK} say hi". Do nothing else. Then reply with exactly: DONE`
const noSkills = async () => ({ dir: realpathSync(mkdtempSync(join(tmpdir(), 'orbit-live-tools-skills-'))), skills: [] })

describe.skipIf(process.env['ORBIT_LIVE'] !== '1')('session tools through the adapters (live)', () => {
  const own: string[] = []
  const temp = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-live-tools-')))
    own.push(dir)
    return dir
  }
  const calls: { runId: string; args: Record<string, unknown> }[] = []
  const server = new SessionToolsServer({ version: '0.0.0-live', log: (m) => console.log(m) })
  /** Tools that only record the call: each test but the end-to-end one runs on these (bound before each test). */
  const recording = {
    start: async (runId: string, args: Record<string, unknown>) => {
      calls.push({ runId, args })
      return `Started side session "probe" on claude (claude-haiku-5-5). Link: orbit://session/claude/00000000-0000-4000-8000-000000000001`
    },
    send: async () => 'Sent.',
    wait: async () => 'It finished its turn. It gave no reply.',
    read: async () => 'No session on this Mac matches.',
    list: async () => 'This session has no side sessions.',
    cost: async () => '$0.00 at API list prices (this session)',
    notify: async () => { throw new Error('No notifications') },
  }
  beforeAll(async () => {
    await server.open()
  })
  beforeEach(() => server.bind(recording))
  afterAll(() => {
    server.close()
    for (const dir of own) rmSync(dir, { recursive: true, force: true })
  })

  /** Orbit's two tools as each CLI names them: Claude mcp__orbit__x, agy mcp_orbit_x, Codex orbit.x. */
  const ORBIT_TOOL = /^(?:mcp__orbit__|mcp_orbit_|orbit\.)(?:start|list)_side_sessions?$/

  /**
   * Whether an approval asks for one of Orbit's tools, by the tool name its structured fields carry (never by text
   * anywhere in it, which a tool's input could hold): only those are approved, every other request is declined.
   */
  function asksForOrbitTool(prompt: unknown, allowed: RegExp): boolean {
    const p = (prompt ?? {}) as Record<string, unknown>
    const params = (p['params'] ?? {}) as Record<string, unknown>
    const call = (params['toolCall'] ?? p['toolCall'] ?? {}) as Record<string, unknown>
    return [p['tool_name'], p['toolName'], p['tool'], call['name']].some((name) => typeof name === 'string' && allowed.test(name))
  }

  function record(adapter: ProviderAdapter, allowed = ORBIT_TOOL, onlyRun?: string) {
    const events = new Map<string, NormalizedEvent[]>()
    const unexpected: string[] = []
    adapter.onEvent((runId, e) => {
      if (onlyRun && onlyRun !== runId) return
      if (!events.has(runId)) events.set(runId, [])
      events.get(runId)!.push(e)
      if (e.type !== 'request.opened') return
      const said = JSON.stringify(e.prompt)
      const ours = e.kind === 'approval' && asksForOrbitTool(e.prompt, allowed)
      console.log(`live tools: ${runId} asked (${ours ? 'allowed' : 'declined'}): ${said.slice(0, 400)}`)
      if (!ours) unexpected.push(`${e.kind}: ${said.slice(0, 300)}`)
      const answer: RequestAnswer = e.kind === 'approval' ? { kind: 'approval', decision: ours ? 'accept' : 'decline' } : { kind: 'question', answers: {} }
      void adapter.answer(runId, e.providerRequestId, answer).catch((err) => console.log(`live tools: answer failed: ${err}`))
    })
    const of = (runId: string) => events.get(runId) ?? []
    const ended = (runId: string) => of(runId).some((e) => e.type === 'turn.completed' || e.type === 'run.failed')
    const answer = (runId: string) => {
      const said = of(runId).flatMap((e) => (e.type === 'message' && e.role === 'assistant' ? [e] : []))
      const finals = said.filter((e) => e.final)
      return (finals.length ? finals : said).map((e) => e.text).join('')
    }
    const tools = (runId: string) => of(runId).flatMap((e) => (e.type === 'tool.started' ? [e.name] : []))
    const failures = (runId: string) => of(runId).flatMap((e) => (e.type === 'run.failed' ? [e.message] : []))
    const asked = (runId: string) => of(runId).filter((e) => e.type === 'request.opened').length
    return { ended, answer, tools, failures, unexpected, asked, clear: () => events.clear() }
  }

  /**
   * Waits for run `runId`'s turn to end, then checks it went as asked: no failure, no request but Orbit's tool's, the
   * tool called once for this run with the prompt asked for, and the reply DONE.
   */
  async function expectOneCall(seen: ReturnType<typeof record>, runId: string, label: string) {
    await vi.waitFor(() => expect(seen.ended(runId)).toBe(true), { timeout: 200_000, interval: 500 })
    console.log(`live ${label}:`, seen.tools(runId).join(', '), '->', seen.answer(runId))
    expect(seen.failures(runId)).toEqual([])
    expect(seen.unexpected).toEqual([])
    const mine = calls.filter((c) => c.runId === runId)
    expect(mine).toHaveLength(1)
    expect(String(mine[0]!.args['prompt'])).toContain(MARK)
    expect(seen.answer(runId)).toContain('DONE')
  }

  const openAdapter = (provider: 'claude' | 'codex' | 'gemini') => provider === 'claude' ? new ClaudeAdapter({ injectSkills: noSkills })
      : provider === 'codex' ? new CodexAdapter({ injectSkills: noSkills })
        : new GeminiAdapter({ sessionToolsInstructions: () => server.instructions(), injectSkills: noSkills, toollessHome: temp() })

  const closeAdapter = async (adapter: ProviderAdapter, runId: string, ref?: string) => {
    await adapter.stop(runId).catch(() => {})
    if (adapter instanceof CodexAdapter && ref) await adapter.call('thread/archive', { threadId: ref }).catch(() => {})
    await adapter.dispose()
    if (adapter instanceof CodexAdapter) {
      await stopCodexWatcher()
      await stopCodexServer()
    }
  }

  it.each(['claude', 'codex', 'gemini'] as const)('%s proposes work preferences in plain language', { timeout: 240_000 }, async provider => {
    const adapter = openAdapter(provider)
    const runId = 'live-preferences-' + provider
    const seen = record(adapter, /^(?:mcp__orbit__|mcp_orbit_|orbit\.)(?:request_orbit_preferences|orbit_capabilities)$/, runId)
    const proposed = vi.fn(async (_id: string, _args: Record<string, unknown>) => 'Canceled. No preferences changed. Do not retry.')
    server.bind({
      ...recording, preferences: proposed,
      capabilities: async (_id, args, exposed) => JSON.stringify(discoveryAnswer(args, { provider, exposed })),
    })
    let ref: string | undefined
    try {
      ref = (await adapter.start({
        runId, folder: temp(), sessionTools: true, permissionProfile: 'auto',
        model: provider === 'claude' ? 'claude-haiku-5-5' : DEFAULT_MODEL[provider].model,
      }, {
        text: 'In Orbit, please set my personal tasks to suggestions only and turn on desktop alerts when work finishes. ' +
          'Propose these two changes together for my review. Use only Orbit tools. Do not use files or external services.',
        images: [],
      })).nativeRef
      await vi.waitFor(() => expect(seen.ended(runId)).toBe(true), { timeout: 200_000, interval: 500 })
      expect(seen.failures(runId)).toEqual([])
      expect(seen.unexpected).toEqual([])
      expect(proposed, seen.answer(runId).slice(0, 400)).toHaveBeenCalledTimes(1)
      expect(proposed.mock.calls[0]!.slice(0, 2)).toEqual([runId, { tasks: 'suggests', finished: 'on' }])
    } finally {
      await closeAdapter(adapter, runId, ref)
    }
  })

  it.each(['claude', 'codex', 'gemini'] as const)('%s discovers capabilities on launch and resume', { timeout: 480_000 }, async provider => {
    const open = () => openAdapter(provider)
    let adapter = open()
    const runId = 'live-discovery-' + provider
    const cfg = { runId, folder: temp(), sessionTools: true as const, permissionProfile: 'auto' as const,
      model: provider === 'claude' ? 'claude-haiku-5-5' : DEFAULT_MODEL[provider].model }
    const observe = () => record(adapter, /^(?:mcp__orbit__|mcp_orbit_|orbit\.)orbit_capabilities$/, runId)
    let seen = observe()
    const lookups: unknown[] = []
    server.bind({
      ...recording,
      capabilities: async (id, args, exposed) => {
        expect(id).toBe(runId)
        lookups.push(args.id)
        return JSON.stringify(discoveryAnswer(args, { provider, exposed }))
      },
    })
    const ask = (id: string) => ({
      text: 'Call only the Orbit MCP tool orbit_capabilities exactly once, with id "' + id +
        '". Do not run the workflow. Return only its title or MISSING if the tool is absent.', images: [],
    })
    const check = async (title: string) => {
      await vi.waitFor(() => expect(seen.ended(runId)).toBe(true), { timeout: 200_000, interval: 500 })
      expect(seen.failures(runId)).toEqual([])
      expect(seen.unexpected).toEqual([])
      expect(seen.answer(runId)).toContain(title)
    }
    let ref: string | undefined
    try {
      // The first turn has neither a tool name nor a capability ID to copy.
      ref = (await adapter.start(cfg, {
        text: 'Consult Orbit’s feature directory to find how to compare previous reports. Return the matching feature title only. Do not run the task, access files or contact external services.',
        images: [],
      })).nativeRef
      await check('Compare previous reports')
      expect(lookups.length).toBeGreaterThan(0)
      lookups.length = 0
      seen.clear()
      await adapter.send(runId, ask('managed-history'))
      await check('Compare previous reports')
      // A live adapter may treat resume as a no-op. Reopen the native conversation in a fresh one.
      await adapter.stop(runId)
      await adapter.dispose()
      adapter = open()
      seen = observe()
      await adapter.resume({ ...cfg, nativeRef: ref })
      seen.clear()
      await adapter.send(runId, ask('managed-schedule'))
      await check('Schedule recurring checks')
      expect(lookups).toEqual(['managed-history', 'managed-schedule'])
    } finally {
      await closeAdapter(adapter, runId, ref)
    }
  })

  it('claude calls start_side_session for its own run', { timeout: 240_000 }, async () => {
    const claude = new ClaudeAdapter({ injectSkills: noSkills })
    const seen = record(claude)
    const runId = 'live-tools-claude'
    try {
      await claude.start({ runId, folder: temp(), model: 'claude-haiku-5-5', permissionProfile: 'auto', sessionTools: true }, { text: ASK, images: [] })
      await expectOneCall(seen, runId, 'claude tools')
    } finally {
      await claude.stop(runId).catch(() => {})
      await claude.dispose()
    }
  })

  describe('codex', () => {
    const codex = new CodexAdapter({ injectSkills: noSkills })
    const threads: string[] = []
    let model = ''
    beforeAll(async () => {
      const models = await codex.call<ModelListResponse>('model/list', {})
      model = models.data.find((m) => !m.hidden && /affordable/i.test(m.description))?.id ?? DEFAULT_MODEL.codex.model
    })
    afterAll(async () => {
      for (const threadId of threads) await codex.call('thread/archive', { threadId }).catch(() => {})
      await codex.dispose()
      const started = readCodexServerRecord()
      await stopCodexWatcher()
      await stopCodexServer()
      if (started) console.log(`live codex: stopped the app-server these tests started (pid ${started.pid})`)
    })

    it('codex saves a reviewer through Orbit and Claude tests the portable rule', { timeout: 240_000 }, async () => {
      const home = temp()
      const runId = 'live-tools-draft'
      server.bind({
        ...recording,
        notify: async () => { throw new Error('No notifications') },
        draft: async (id, args) => {
          expect(id).toBe(runId)
          new PortableAgents(() => home).save(reviewer(args))
          return 'Saved as a local draft.'
        },
      })
      const seen = record(codex, /^(?:orbit\.|mcp__orbit__)draft_pr_reviewer$/, runId)
      const text = 'Save a local Orbit agent draft named Expired login links. When a GitHub pull request opens, privately flag any path that starts a session with an expired login link, including redirects. No external writes. Include two synthetic examples. Use only the Orbit draft_pr_reviewer tool, once. Do not deploy.'
      const { nativeRef } = await codex.start({ runId, folder: temp(), model, permissionProfile: 'auto', sessionTools: true }, { text, images: [] })
      threads.push(nativeRef)
      await vi.waitFor(() => expect(seen.ended(runId)).toBe(true), { timeout: 200_000, interval: 500 })
      expect(seen.failures(runId)).toEqual([])
      expect(seen.unexpected).toEqual([])
      const { drafts } = new PortableAgents(() => home).list()
      expect(drafts).toHaveLength(1)
      expect(drafts[0].definition.on).toEqual(REVIEWER.on)
      const hk = createHousekeeper('claude')!
      try {
        const results = await testReviewer(hk, { ...drafts[0].definition, examples: REVIEWER.examples })
        expect(results.map(r => r.actual)).toEqual(['flag', 'no_finding'])
      } finally { await hk.dispose?.() }
    })

    it('codex calls start_side_session for its own run, from inside its sandbox', { timeout: 240_000 }, async () => {
      const seen = record(codex)
      const runId = 'live-tools-codex'
      const { nativeRef } = await codex.start({ runId, folder: temp(), model, permissionProfile: 'auto', sessionTools: true }, { text: ASK, images: [] })
      threads.push(nativeRef)
      await expectOneCall(seen, runId, 'codex tools')

      // A fork of that thread calls the tools as its own run, not its source's (thread/fork takes the config override).
      const forkRun = 'live-tools-codex-fork'
      const fork = await codex.start({ runId: forkRun, folder: temp(), model, permissionProfile: 'auto', sessionTools: true, forkFrom: nativeRef }, { text: ASK, images: [] })
      threads.push(fork.nativeRef)
      await expectOneCall(seen, forkRun, 'codex fork tools')
      expect(calls.filter((c) => c.runId === runId)).toHaveLength(1)
    })
  })

  // End to end through the supervisor and the real tools: the parent's side session is a second real Claude run,
  // recorded under the parent, and the parent's next turn reads its reply back with list_side_sessions.
  it('a claude session starts a real side session under itself and reads its reply back', { timeout: 480_000 }, async () => {
    const db = openDb(dbPath())
    const claude = new ClaudeAdapter({ injectSkills: noSkills })
    const seen = record(claude)
    const supervisor = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), dot: new FakeAdapter('dot') }, () => {})
    const deps: SessionsDeps = { db, supervisor, sources: [], home: tmpdir(), log: () => {}, folderChecks: macOSBlocks(async () => {}) }
    // This check calls no session_cost, so nothing reads records.
    const tools = sessionToolHandlers(deps, async () => {}, new TurnWaits(db, (runId) => supervisor.heldFor(runId).length > 0))
    server.bind(tools)
    const folder = temp()
    const runs: string[] = []
    try {
      const parent = await startSession(deps, {
        provider: 'claude', model: 'claude-haiku-5-5', effort: null, fast: false, folder, permissionProfile: 'auto', images: [],
        text: 'Call the start_side_session tool from the orbit MCP server exactly once, with the prompt "Reply with exactly: CHILD-7310". Then reply with exactly: STARTED',
      })
      runs.push(parent.id)
      await vi.waitFor(() => expect(seen.ended(parent.id)).toBe(true), { timeout: 200_000, interval: 500 })
      const child = db.prepare('SELECT id, parent_ref FROM runs WHERE id != ?').get(parent.id) as { id: string; parent_ref: string } | undefined
      expect(child?.parent_ref).toBe(`claude:${getRun(db, parent.id)!.nativeRef}`)
      runs.push(child!.id)
      expect(getRun(db, child!.id)).toMatchObject({ provider: 'claude', model: 'claude-haiku-5-5', permissionProfile: 'auto', folder })
      await vi.waitFor(() => expect(seen.ended(child!.id)).toBe(true), { timeout: 200_000, interval: 500 })
      expect(seen.answer(child!.id)).toContain('CHILD-7310')

      const before = seen.answer(parent.id)
      expect(before).not.toContain('CHILD-7310')
      await supervisor.continueRun(parent.id, { text: 'Call list_side_sessions from the orbit MCP server, then reply with the latest reply it shows, word for word.', images: [] })
      await vi.waitFor(() => expect(seen.answer(parent.id)).toContain('CHILD-7310'), { timeout: 200_000, interval: 500 })
      console.log('live e2e:', seen.tools(parent.id).join(', '), '->', seen.answer(parent.id))
      expect(seen.tools(parent.id)).toEqual(expect.arrayContaining(['mcp__orbit__start_side_session', 'mcp__orbit__list_side_sessions']))
      expect(seen.unexpected).toEqual([])
    } finally {
      for (const id of runs) await claude.stop(id).catch(() => {})
      await claude.dispose()
      db.close()
    }
  })

  it('antigravity calls start_side_session for its own run', { timeout: 240_000 }, async () => {
    const gemini = new GeminiAdapter({ sessionToolsInstructions: () => server.instructions(), injectSkills: noSkills, toollessHome: temp() })
    const seen = record(gemini)
    const runId = 'live-tools-agy'
    try {
      await gemini.start({ runId, folder: temp(), model: DEFAULT_MODEL.gemini.model, permissionProfile: 'auto', sessionTools: true }, { text: ASK, images: [] })
      await expectOneCall(seen, runId, 'agy tools')
      // Its auto lets Orbit's own tool through, as Claude's and Codex's do: nothing asked.
      expect(seen.asked(runId)).toBe(0)
    } finally {
      await gemini.stop(runId).catch(() => {})
      await gemini.dispose()
    }
  })

  // agy never shows its model a server's instructions, so the adapter appends them to the session's system prompt
  //. Both sentences asked for are said only there, in no tool's description.
  it('antigravity reads Orbit\'s instructions, on a new session and on one resumed with the tools', { timeout: 480_000 }, async () => {
    const ask =
      'Do not call any tool. From your instructions about Orbit, quote word for word (1) the sentence that says how to ' +
      'link a file the user should look at, and (2) the sentence that says whether to copy session cost into a tracker. Write NONE ' +
      'for any you do not have.'
    const quoted = ['as a Markdown link to its absolute path', 'Never copy session cost into a tracker.']
    // Typed out, so the model is seen quoting the real text; checked against it, so a rewording fails here, not as a miss.
    for (const sentence of quoted) expect(INSTRUCTIONS).toContain(sentence)
    const expectQuoted = async (seen: ReturnType<typeof record>, run: string, label: string) => {
      await vi.waitFor(() => expect(seen.ended(run)).toBe(true), { timeout: 200_000, interval: 500 })
      console.log(`live agy instructions (${label}):`, seen.answer(run))
      expect(seen.failures(run)).toEqual([])
      // Called no tool, so the quotes came from its system prompt, never a file it read.
      expect(seen.tools(run)).toEqual([])
      for (const sentence of quoted) expect(seen.answer(run)).toContain(sentence)
      expect(seen.unexpected).toEqual([])
    }
    const runId = 'live-tools-agy-instructions'
    const resumedRun = 'live-tools-agy-instructions-resumed'
    const base = { model: DEFAULT_MODEL.gemini.model, permissionProfile: 'auto' as const }
    let gemini = new GeminiAdapter({ sessionToolsInstructions: () => server.instructions(), injectSkills: noSkills, toollessHome: temp() })
    try {
      const seen = record(gemini)
      await gemini.start({ ...base, runId, folder: temp(), sessionTools: true }, { text: ask, images: [] })
      await expectQuoted(seen, runId, 'new')

      // A session made without them (as one from before Orbit sent them) gets them when resumed with the tools, in a new
      // agy process: agy keeps a session's first append, so only one it never had shows that resume carries it too.
      const folder = temp()
      const plain = record(gemini)
      const { nativeRef } = await gemini.start({ ...base, runId: resumedRun, folder }, { text: 'Reply with exactly: OK', images: [] })
      await vi.waitFor(() => expect(plain.ended(resumedRun)).toBe(true), { timeout: 200_000, interval: 500 })
      expect(plain.failures(resumedRun)).toEqual([])
      await gemini.dispose()
      gemini = new GeminiAdapter({ sessionToolsInstructions: () => server.instructions(), injectSkills: noSkills, toollessHome: temp() })
      await gemini.resume({ ...base, runId: resumedRun, folder, sessionTools: true, nativeRef })
      // Recorded from here, so nothing agy replays on resume can stand in for the new turn's answer.
      const resumed = record(gemini)
      await gemini.send(resumedRun, { text: ask, images: [] })
      await expectQuoted(resumed, resumedRun, 'resumed')
    } finally {
      for (const id of [runId, resumedRun]) await gemini.stop(id).catch(() => {})
      await gemini.dispose()
    }
  })
})
