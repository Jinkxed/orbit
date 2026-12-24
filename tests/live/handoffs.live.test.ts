/**
 * Live: each real CLI, as the parent, blocks in Orbit's tools while its side session works, through the real
 * relay, socket, supervisor and wait, and reads the side session's reply back. The side session is a stand-in
 * (FakeAdapter) the test ends when it chooses, so the wait is the parent CLI's real one:
 * - Claude: start_side_session with wait, then send_to_session with wait into the same side session (the loop).
 * - Codex: start_side_session with wait (its tool_timeout_sec lets the call wait).
 * - Antigravity: agy ends a tool call at 180 s, so a wait on a side session that never ends answers "still working"
 *   before then (waitBudgetMs), and wait_for_session then gets the reply.
 * - Both ways: Claude as the side session finds its starter with list_side_sessions and sends to it with wait.
 * Fresh temp folders, the temp data root (tests/live/setup.ts), the cheapest models. Only approvals of Orbit's own
 * tools are allowed; any other request is declined and fails the test.
 */
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ClaudeAdapter } from '../../src/main/providers/claude/adapter'
import { CodexAdapter } from '../../src/main/providers/codex/adapter'
import type { ModelListResponse } from '../../src/main/providers/codex/protocol/v2/ModelListResponse'
import { readCodexServerRecord, stopCodexServer } from '../../src/main/providers/codex/server'
import { stopCodexWatcher } from '../../src/main/providers/codex/watcher'
import { GeminiAdapter } from '../../src/main/providers/gemini/adapter'
import { FakeAdapter } from '../../src/main/providers/fake'
import type { ProviderAdapter } from '../../src/main/providers/types'
import { macOSBlocks } from '../../src/main/folderGrant'
import { dbPath } from '../../src/main/paths'
import { type SessionsDeps, startSession } from '../../src/main/sessions'
import { SessionToolsServer } from '../../src/main/sessionTools/server'
import { sessionToolHandlers } from '../../src/main/sessionTools/tools'
import { TurnWaits } from '../../src/main/sessionTools/waits'
import { openDb } from '../../src/main/store/db'
import { getRun } from '../../src/main/store/runs'
import { RunSupervisor } from '../../src/main/supervisor'
import { runLink } from '../../src/shared/orbitLinks'
import { DEFAULT_MODEL, findModel } from '../../src/shared/models'
import type { CliProvider, NormalizedEvent, Provider, RequestAnswer } from '../../src/shared/types'

const noSkills = async () => ({ dir: realpathSync(mkdtempSync(join(tmpdir(), 'orbit-live-handoffs-skills-'))), skills: [] })
/** Orbit's tools as each CLI names them: Claude mcp__orbit__x, agy mcp_orbit_x, Codex orbit.x. */
const ORBIT_TOOL = /^(?:mcp__orbit__|mcp_orbit_|orbit\.)(?:start_side_session|start_parent_session|send_to_session|wait_for_session|read_session|list_side_sessions)$/

describe.skipIf(process.env['ORBIT_LIVE'] !== '1')('agent handoffs through the real CLIs (live)', () => {
  const own: string[] = []
  const temp = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-live-handoffs-')))
    own.push(dir)
    return dir
  }
  const server = new SessionToolsServer({ version: '0.0.0-live', log: (m) => console.log(m) })
  beforeAll(() => server.open())
  afterAll(() => {
    server.close()
    for (const dir of own) rmSync(dir, { recursive: true, force: true })
  })

  /** Orbit wired as app.ts wires it, with `parent` real and every other provider a stand-in the test drives. */
  function orbit(parentProvider: CliProvider, real: ProviderAdapter) {
    const db = openDb(dbPath())
    const fakes = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), dot: new FakeAdapter('dot') }
    const adapters = { ...fakes, [parentProvider]: real } as Record<Provider, ProviderAdapter>
    const waits = TurnWaits.forSupervisor(db, () => supervisor)
    const supervisor = new RunSupervisor(db, adapters, () => waits.changed(), { onTurnEnded: (run) => waits.turnEnded(run) }, { sessionTools: () => true, heldChanged: () => waits.changed() })
    const deps: SessionsDeps = { db, supervisor, sources: [], home: tmpdir(), log: () => {}, folderChecks: macOSBlocks(async () => {}) }
    server.bind(sessionToolHandlers(deps, async () => {}, waits))
    const seen = record(real)
    /** The side session started under the parent, once there is one. */
    const child = (parentId: string) => db.prepare('SELECT id FROM runs WHERE id != ? ORDER BY rowid DESC LIMIT 1').get(parentId) as { id: string } | undefined
    /** The stand-in side session ends its turn with `reply`. */
    const finish = (provider: Provider, runId: string, reply: string) => {
      fakes[provider].emit(runId, { type: 'message', role: 'assistant', text: reply, final: true })
      fakes[provider].emit(runId, { type: 'turn.completed' })
    }
    /** The parent CLI is blocked in one of Orbit's waits. */
    const blocked = async (caller: string, previous = 0) => {
      await vi.waitFor(() => expect(waits.size === 1 || seen.turnsEnded(caller) > previous).toBe(true), { timeout: 200_000, interval: 250 })
      expect(waits.size, seen.failures(caller).at(-1) ?? seen.finals(caller).at(-1)).toBe(1)
    }
    return { db, waits, deps, fakes, seen, child, finish, blocked, close: () => (waits.close(), db.close()) }
  }

  function record(adapter: ProviderAdapter) {
    const events = new Map<string, NormalizedEvent[]>()
    const unexpected: string[] = []
    adapter.onEvent((runId, e) => {
      if (!events.has(runId)) events.set(runId, [])
      events.get(runId)!.push(e)
      if (e.type === 'tool.started' || e.type === 'run.failed' || (e.type === 'message' && e.final)) console.log(`live handoffs: ${runId} ${JSON.stringify(e).slice(0, 400)}`)
      if (e.type !== 'request.opened') return
      const p = (e.prompt ?? {}) as Record<string, unknown>
      const call = ((p['params'] as Record<string, unknown> | undefined)?.['toolCall'] ?? p['toolCall'] ?? {}) as Record<string, unknown>
      const ours = e.kind === 'approval' && [p['tool_name'], p['toolName'], p['tool'], call['name']].some((n) => typeof n === 'string' && ORBIT_TOOL.test(n))
      console.log(`live handoffs: ${runId} asked (${ours ? 'allowed' : 'declined'}): ${JSON.stringify(e.prompt).slice(0, 300)}`)
      if (!ours) unexpected.push(`${e.kind}: ${JSON.stringify(e.prompt).slice(0, 300)}`)
      const answer: RequestAnswer = e.kind === 'approval' ? { kind: 'approval', decision: ours ? 'accept' : 'decline' } : { kind: 'question', answers: {} }
      void adapter.answer(runId, e.providerRequestId, answer).catch((err) => console.log(`live handoffs: answer failed: ${err}`))
    })
    const of = (runId: string) => events.get(runId) ?? []
    const turnsEnded = (runId: string) => of(runId).filter((e) => e.type === 'turn.completed' || e.type === 'run.failed').length
    const finals = (runId: string) => of(runId).flatMap((e) => (e.type === 'message' && e.role === 'assistant' && e.final ? [e.text] : []))
    const tools = (runId: string) => of(runId).flatMap((e) => (e.type === 'tool.started' ? [e.name] : []))
    const failures = (runId: string) => of(runId).flatMap((e) => (e.type === 'run.failed' ? [e.message] : []))
    return { turnsEnded, finals, tools, failures, unexpected }
  }

  const project = () => {
    const folder = temp()
    writeFileSync(join(folder, 'guide.txt'), 'sample')
    return folder
  }
  function deliver(db: ReturnType<typeof openDb>, childId: string) {
    const folder = getRun(db, childId)!.folder
    expect(readFileSync(join(folder, 'inputs/guide.txt'), 'utf8')).toBe('sample')
    writeFileSync(join(folder, 'output/site.html'), 'sample result')
  }
  function verifyResult(db: ReturnType<typeof openDb>, childId: string) {
    const result = db.prepare('SELECT folder FROM side_results WHERE run_id = ?').get(childId)
    expect(readFileSync(join(String(result?.folder), 'output/site.html'), 'utf8')).toBe('sample result')
  }

  const startWaiting = (provider: CliProvider, mark: string) =>
    `Call the start_side_session tool from the orbit MCP server exactly once, with provider "${provider}", workspace "scratch", inputs ["guide.txt"], wait set to true, ` +
    `and the prompt "${mark}". It returns the side session's reply. Then reply with that reply's last line, word for word, and nothing else.`

  it('claude waits on a side session it starts, then sends it a follow-up and waits again (the loop)', { timeout: 480_000 }, async () => {
    const claude = new ClaudeAdapter({ injectSkills: noSkills })
    const o = orbit('claude', claude)
    const runs: string[] = []
    try {
      const parent = await startSession(o.deps, {
        provider: 'claude', model: 'claude-haiku-5-5', effort: null, fast: false, folder: project(), permissionProfile: 'auto', images: [],
        text: startWaiting('codex', 'Write the proposal'),
      })
      runs.push(parent.id)
      // The real CLI is blocked in the call: Orbit holds its wait, and the parent still reads as working.
      await o.blocked(parent.id)
      const child = o.child(parent.id)!
      expect(getRun(o.db, parent.id)!.status).toBe('running')
      expect(getRun(o.db, child.id)!.provider).toBe('codex')
      deliver(o.db, child.id)
      o.finish('codex', child.id, 'PROPOSAL-4412')
      await vi.waitFor(() => expect(o.seen.turnsEnded(parent.id)).toBe(1), { timeout: 200_000, interval: 500 })
      verifyResult(o.db, child.id)
      console.log('live claude start+wait:', o.seen.tools(parent.id).join(', '), '->', o.seen.finals(parent.id).at(-1))
      expect(o.seen.finals(parent.id).at(-1)).toContain('PROPOSAL-4412')

      const link = `orbit://session/codex/${getRun(o.db, child.id)!.nativeRef}`
      await o.deps.supervisor.continueRun(parent.id, {
        text: `Call the send_to_session tool from the orbit MCP server exactly once, with session "${link}", prompt "Revise it", inputs ["guide.txt"], and wait set to true. Then reply with its reply's last line, word for word, and nothing else.`,
        images: [],
      })
      await o.blocked(parent.id, 1)
      const workspace = getRun(o.db, child.id)!.folder
      const inputs = readdirSync(workspace).find((name) => name.startsWith('inputs-'))
      expect(readFileSync(join(workspace, inputs!, 'guide.txt'), 'utf8')).toBe('sample')
      o.finish('codex', child.id, 'REVISION-9031')
      await vi.waitFor(() => expect(o.seen.turnsEnded(parent.id)).toBe(2), { timeout: 200_000, interval: 500 })
      console.log('live claude send+wait:', o.seen.tools(parent.id).join(', '), '->', o.seen.finals(parent.id).at(-1))
      expect(o.seen.finals(parent.id).at(-1)).toContain('REVISION-9031')
      expect(o.seen.tools(parent.id)).toEqual(expect.arrayContaining(['mcp__orbit__start_side_session', 'mcp__orbit__send_to_session']))
      // One side session the whole loop: the follow-up went into it, no second one started.
      expect((o.db.prepare('SELECT count(*) AS n FROM runs').get() as { n: number }).n).toBe(2)
      expect(o.seen.failures(parent.id)).toEqual([])
      expect(o.seen.unexpected).toEqual([])
    } finally {
      for (const id of runs) await claude.stop(id).catch(() => {})
      await claude.dispose()
      o.close()
    }
  })

  it('claude yields a delegation wait to a queued composer reply while the worker runs', async () => {
    const claude = new ClaudeAdapter({ injectSkills: noSkills })
    const o = orbit('claude', claude)
    let lead: string | undefined
    try {
      const parent = await startSession(o.deps, {
        provider: 'claude', model: 'claude-opus-5-5', effort: 'high', fast: false, folder: project(), permissionProfile: 'auto', images: [],
        delegation: 'balanced',
        text: 'Use orbit start_side_session with provider codex, model gpt-6.2-sol, role execute, wait false and prompt "Review guide.txt". Then call wait_for_session for its result. No other work.',
      })
      lead = parent.id
      await o.blocked(parent.id)
      const child = o.child(parent.id)!
      const text = 'Change of plan. Leave the worker running. Reply with just UPDATED-641 and do nothing else.'
      await o.deps.supervisor.continueRun(parent.id, { text, composerRequest: text, images: [] })
      expect(o.waits.size).toBe(0)
      await vi.waitFor(() => expect(o.seen.turnsEnded(parent.id)).toBe(2), { timeout: 90_000, interval: 250 })
      expect(o.seen.finals(parent.id).at(-1)).toContain('UPDATED-641')
      expect(o.seen.failures(parent.id)).toEqual([])
      expect(o.seen.unexpected).toEqual([])
      expect(getRun(o.db, child.id)?.status).toBe('running')
      o.finish('codex', child.id, 'Done')
    } finally {
      if (lead) await claude.stop(lead).catch(() => {})
      await claude.dispose()
      o.close()
    }
  })

  it('claude delivers a composer handoff to an unrelated Codex session and reads its reply', { timeout: 480_000 }, async () => {
    const claude = new ClaudeAdapter({ injectSkills: noSkills })
    const o = orbit('claude', claude)
    let caller: string | undefined
    try {
      const folder = temp()
      const target = await startSession(o.deps, {
        provider: 'codex', model: DEFAULT_MODEL.codex.model, effort: null, fast: false, folder, permissionProfile: 'auto', text: 'Plan the site',
      })
      o.finish('codex', target.id, 'Ready')
      const source = await startSession(o.deps, {
        provider: 'claude', model: 'claude-haiku-5-5', effort: null, fast: false, folder, permissionProfile: 'auto',
        text: `Send this question to ${runLink(target)}. Use the orbit send_to_session tool once with prompt "Which color?" and wait true. Reply with only the last line of its reply.`,
      }, async (_target, message) => ({ ...message, composerRequest: message.text }))
      caller = source.id
      await o.blocked(source.id)
      expect(o.fakes.codex.callsOf('send')).toEqual([expect.objectContaining({
        runId: target.id, text: expect.stringContaining(`(${runLink(source)}), not from the user:\n\nWhich color?`),
      })])
      o.finish('codex', target.id, 'COLOR-7403')
      await vi.waitFor(() => expect(o.seen.turnsEnded(source.id)).toBe(1), { timeout: 200_000, interval: 500 })
      expect(o.seen.finals(source.id).at(-1)).toContain('COLOR-7403')
      expect(o.seen.failures(source.id)).toEqual([])
      expect(o.seen.unexpected).toEqual([])
    } finally {
      if (caller) await claude.stop(caller).catch(() => {})
      await claude.dispose()
      o.close()
    }
  })

  it('claude, as a side session, finds the session that started it and sends to it with wait (both ways)', { timeout: 480_000 }, async () => {
    const claude = new ClaudeAdapter({ injectSkills: noSkills })
    const o = orbit('claude', claude)
    const runs: string[] = []
    try {
      const folder = temp()
      // The starter is a stand-in Codex session whose own turn is over.
      const parent = await startSession(o.deps, {
        provider: 'codex', model: DEFAULT_MODEL.codex.model, effort: null, fast: false, folder, permissionProfile: 'auto', images: [], text: 'Plan the site',
      })
      o.finish('codex', parent.id, 'Started the builder')
      const child = await startSession(o.deps, {
        provider: 'claude', model: 'claude-haiku-5-5', effort: null, fast: false, folder, permissionProfile: 'auto', images: [],
        parent: { ref: { type: 'run', id: parent.id }, fork: false },
        text:
          'Call the list_side_sessions tool from the orbit MCP server once: it names the session that started you, with its link. ' +
          'Then call the send_to_session tool from the orbit MCP server exactly once, with that link as session, the prompt ' +
          '"Which color?", and wait set to true. Then reply with its reply\'s last line, word for word, and nothing else.',
      })
      runs.push(child.id)
      await o.blocked(child.id)
      const sent = o.fakes.codex.callsOf('send').at(-1) as { runId: string; text: string } | undefined
      expect(sent?.runId).toBe(parent.id)
      expect(sent?.text).toMatch(/^From your side session ".+" \(orbit:\/\/session\/claude\/.+\), not from the user:\n\nWhich color\?$/)
      o.finish('codex', parent.id, 'COLOR-5150')
      await vi.waitFor(() => expect(o.seen.turnsEnded(child.id)).toBe(1), { timeout: 200_000, interval: 500 })
      console.log('live claude to its starter:', o.seen.tools(child.id).join(', '), '->', o.seen.finals(child.id).at(-1))
      expect(o.seen.finals(child.id).at(-1)).toContain('COLOR-5150')
      expect(o.seen.tools(child.id)).toEqual(expect.arrayContaining(['mcp__orbit__list_side_sessions', 'mcp__orbit__send_to_session']))
      expect(o.seen.failures(child.id)).toEqual([])
      expect(o.seen.unexpected).toEqual([])
    } finally {
      for (const id of runs) await claude.stop(id).catch(() => {})
      await claude.dispose()
      o.close()
    }
  })

  it('a delegated Codex worker starts a new parent on a direct composer request', { timeout: 360_000 }, async () => {
    const codex = new CodexAdapter({ injectSkills: noSkills })
    const o = orbit('codex', codex)
    let thread: string | null = null
    try {
      const lead = await startSession(o.deps, {
        provider: 'claude', model: DEFAULT_MODEL.claude.model, fast: false, folder: project(), permissionProfile: 'auto',
        delegation: 'balanced', text: 'Review the export',
      })
      const tools = sessionToolHandlers(o.deps, async () => {}, o.waits)
      await tools.start(lead.id, { provider: 'codex', model: DEFAULT_MODEL.codex.model, role: 'execute', prompt: 'Reply only READY. Use no tools.' })
      const worker = o.child(lead.id)!
      thread = getRun(o.db, worker.id)!.nativeRef
      await vi.waitFor(() => expect(o.seen.turnsEnded(worker.id)).toBe(1), { timeout: 150_000, interval: 250 })
      const text = 'Start a new parent session on Opus. Give it the prompt "Review guide.txt". Return its Orbit link. Do nothing else.'
      await o.deps.supervisor.continueRun(worker.id, { text, composerRequest: text, images: [] })
      await vi.waitFor(() => expect(o.seen.turnsEnded(worker.id)).toBe(2), { timeout: 150_000, interval: 250 })
      expect(o.seen.failures(worker.id)).toEqual([])
      expect(o.seen.unexpected).toEqual([])
      expect(o.seen.tools(worker.id).some(name => name.endsWith('start_parent_session'))).toBe(true)
      const parent = o.db.prepare('SELECT id, parent_ref, agent_started FROM runs WHERE id != ? AND id != ? ORDER BY rowid DESC LIMIT 1').get(lead.id, worker.id)
      expect(parent).toMatchObject({ parent_ref: null, agent_started: 0 })
      const target = getRun(o.db, String(parent!.id))!
      expect(target.provider).toBe('claude')
      expect(o.seen.finals(worker.id).at(-1)).toContain(runLink(target))
    } finally {
      if (thread) await codex.call('thread/archive', { threadId: thread }).catch(() => {})
      await codex.dispose()
      await stopCodexWatcher()
      await stopCodexServer()
      o.close()
    }
  })

  it('codex waits on a side session it starts', { timeout: 360_000 }, async () => {
    const codex = new CodexAdapter({ injectSkills: noSkills })
    const o = orbit('codex', codex)
    let thread: string | null = null
    try {
      const models = await codex.call<ModelListResponse>('model/list', {})
      // The cheapest model Orbit's catalog also knows (startSession takes only those).
      const model = models.data.find((m) => !m.hidden && /affordable/i.test(m.description) && findModel(m.id)?.provider === 'codex')?.id ?? DEFAULT_MODEL.codex.model
      const parent = await startSession(o.deps, {
        provider: 'codex', model, effort: null, fast: false, folder: project(), permissionProfile: 'auto', images: [],
        text: startWaiting('claude', 'Review the site'),
      })
      thread = getRun(o.db, parent.id)!.nativeRef
      await o.blocked(parent.id)
      const child = o.child(parent.id)!
      deliver(o.db, child.id)
      o.finish('claude', child.id, 'REVIEW-2207')
      await vi.waitFor(() => expect(o.seen.turnsEnded(parent.id)).toBe(1), { timeout: 200_000, interval: 500 })
      verifyResult(o.db, child.id)
      console.log('live codex start+wait:', o.seen.tools(parent.id).join(', '), '->', o.seen.finals(parent.id).at(-1))
      expect(o.seen.finals(parent.id).at(-1)).toContain('REVIEW-2207')
      expect(o.seen.failures(parent.id)).toEqual([])
      expect(o.seen.unexpected).toEqual([])
    } finally {
      if (thread) await codex.call('thread/archive', { threadId: thread }).catch(() => {})
      await codex.dispose()
      const started = readCodexServerRecord()
      await stopCodexWatcher()
      await stopCodexServer()
      if (started) console.log(`live codex: stopped the app-server this test started (pid ${started.pid})`)
      o.close()
    }
  })

  it('antigravity, whose tool calls end at 180 s, hears "still working" before then and waits again', { timeout: 600_000 }, async () => {
    const gemini = new GeminiAdapter({ injectSkills: noSkills, toollessHome: temp() })
    const o = orbit('gemini', gemini)
    const runs: string[] = []
    try {
      const parent = await startSession(o.deps, {
        provider: 'gemini', model: DEFAULT_MODEL.gemini.model, effort: null, fast: false, folder: project(), permissionProfile: 'auto', images: [],
        text:
          'Call the start_side_session tool from the orbit MCP server with provider "claude", workspace "scratch", inputs ["guide.txt"], wait set to true, and the prompt "Build it". ' +
          'If its answer says the side session is still working, call the wait_for_session tool with the link it gave, as many times as it takes, ' +
          'until an answer has the side session\'s reply. Then reply with that reply\'s last line, word for word, and nothing else.',
      })
      runs.push(parent.id)
      await o.blocked(parent.id)
      const child = o.child(parent.id)!
      // The side session stays at work past the first call's budget: the parent's next call is a wait_for_session.
      await vi.waitFor(() => expect(o.seen.tools(parent.id).filter((t) => t === 'mcp_orbit_wait_for_session')).toHaveLength(1), { timeout: 300_000, interval: 1000 })
      await o.blocked(parent.id)
      deliver(o.db, child.id)
      o.finish('claude', child.id, 'SITE-5530')
      await vi.waitFor(() => expect(o.seen.turnsEnded(parent.id)).toBe(1), { timeout: 200_000, interval: 500 })
      verifyResult(o.db, child.id)
      console.log('live agy budget:', o.seen.tools(parent.id).join(', '), '->', o.seen.finals(parent.id).at(-1))
      expect(o.seen.finals(parent.id).at(-1)).toContain('SITE-5530')
      // No call was cut off by agy: the first ended with Orbit's "still working", never agy's timeout.
      expect(o.seen.failures(parent.id)).toEqual([])
      expect(o.seen.unexpected).toEqual([])
    } finally {
      for (const id of runs) await gemini.stop(id).catch(() => {})
      await gemini.dispose()
      o.close()
    }
  })
})
