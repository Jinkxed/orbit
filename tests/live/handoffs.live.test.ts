/**
 * Live (TOOL-376): each real CLI, as the parent, blocks in Orbit's tools while its side session works, through the real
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
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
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
import { DEFAULT_MODEL, findModel } from '../../src/shared/models'
import type { CliProvider, NormalizedEvent, Provider, RequestAnswer } from '../../src/shared/types'

const noSkills = async () => ({ dir: realpathSync(mkdtempSync(join(tmpdir(), 'orbit-live-handoffs-skills-'))), skills: [] })
/** Orbit's tools as each CLI names them: Claude mcp__orbit__x, agy mcp_orbit_x, Codex orbit.x. */
const ORBIT_TOOL = /^(?:mcp__orbit__|mcp_orbit_|orbit\.)(?:start_side_session|send_to_session|wait_for_session|read_session|list_side_sessions)$/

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
    const waits = new TurnWaits(db, (runId) => supervisor.heldFor(runId).length > 0)
    const supervisor = new RunSupervisor(db, adapters, () => waits.changed(), { onTurnEnded: (run) => waits.turnEnded(run) }, { sessionTools: () => true })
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
    const blocked = () => vi.waitFor(() => expect(waits.size).toBe(1), { timeout: 200_000, interval: 250 })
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

  const startWaiting = (provider: CliProvider, mark: string) =>
    `Call the start_side_session tool from the orbit MCP server exactly once, with provider "${provider}", wait set to true, ` +
    `and the prompt "${mark}". It returns the side session's reply. Then reply with that reply's last line, word for word, and nothing else.`

  it('claude waits on a side session it starts, then sends it a follow-up and waits again (the loop)', { timeout: 480_000 }, async () => {
    const claude = new ClaudeAdapter({ injectSkills: noSkills })
    const o = orbit('claude', claude)
    const runs: string[] = []
    try {
      const parent = await startSession(o.deps, {
        provider: 'claude', model: 'claude-haiku-5-5', effort: null, fast: false, folder: temp(), permissionProfile: 'auto', images: [],
        text: startWaiting('codex', 'Write the proposal'),
      })
      runs.push(parent.id)
      // The real CLI is blocked in the call: Orbit holds its wait, and the parent still reads as working.
      await o.blocked()
      const child = o.child(parent.id)!
      expect(getRun(o.db, parent.id)!.status).toBe('running')
      expect(getRun(o.db, child.id)!.provider).toBe('codex')
      o.finish('codex', child.id, 'PROPOSAL-4412')
      await vi.waitFor(() => expect(o.seen.turnsEnded(parent.id)).toBe(1), { timeout: 200_000, interval: 500 })
      console.log('live claude start+wait:', o.seen.tools(parent.id).join(', '), '->', o.seen.finals(parent.id).at(-1))
      expect(o.seen.finals(parent.id).at(-1)).toContain('PROPOSAL-4412')

      const link = `orbit://session/codex/${getRun(o.db, child.id)!.nativeRef}`
      await o.deps.supervisor.continueRun(parent.id, {
        text: `Call the send_to_session tool from the orbit MCP server exactly once, with session "${link}", prompt "Revise it", and wait set to true. Then reply with its reply's last line, word for word, and nothing else.`,
        images: [],
      })
      await o.blocked()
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
      await o.blocked()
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

  it('codex waits on a side session it starts', { timeout: 360_000 }, async () => {
    const codex = new CodexAdapter({ injectSkills: noSkills })
    const o = orbit('codex', codex)
    let thread: string | null = null
    try {
      const models = await codex.call<ModelListResponse>('model/list', {})
      // The cheapest model Orbit's catalog also knows (startSession takes only those).
      const model = models.data.find((m) => !m.hidden && /affordable/i.test(m.description) && findModel(m.id)?.provider === 'codex')?.id ?? DEFAULT_MODEL.codex.model
      const parent = await startSession(o.deps, {
        provider: 'codex', model, effort: null, fast: false, folder: temp(), permissionProfile: 'auto', images: [],
        text: startWaiting('claude', 'Review the site'),
      })
      thread = getRun(o.db, parent.id)!.nativeRef
      await o.blocked()
      o.finish('claude', o.child(parent.id)!.id, 'REVIEW-2207')
      await vi.waitFor(() => expect(o.seen.turnsEnded(parent.id)).toBe(1), { timeout: 200_000, interval: 500 })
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
        provider: 'gemini', model: DEFAULT_MODEL.gemini.model, effort: null, fast: false, folder: temp(), permissionProfile: 'auto', images: [],
        text:
          'Call the start_side_session tool from the orbit MCP server with provider "claude", wait set to true, and the prompt "Build it". ' +
          'If its answer says the side session is still working, call the wait_for_session tool with the link it gave, as many times as it takes, ' +
          'until an answer has the side session\'s reply. Then reply with that reply\'s last line, word for word, and nothing else.',
      })
      runs.push(parent.id)
      await o.blocked()
      const child = o.child(parent.id)!
      // The side session stays at work past the first call's budget: the parent's next call is a wait_for_session.
      await vi.waitFor(() => expect(o.seen.tools(parent.id).filter((t) => t === 'mcp_orbit_wait_for_session')).toHaveLength(1), { timeout: 300_000, interval: 1000 })
      await o.blocked()
      o.finish('claude', child.id, 'SITE-5530')
      await vi.waitFor(() => expect(o.seen.turnsEnded(parent.id)).toBe(1), { timeout: 200_000, interval: 500 })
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
