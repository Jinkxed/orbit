/**
 * Live probes for slash commands and skills on every provider (TOOL-29). Each runs the real CLI on raw processes, in
 * fresh temp folders, with test skills built here (`probe-alpha` answers ALPHA-7731 plus its arguments, `probe-beta`
 * answers BETA-4402). They de-risk the design before anything depends on it; the facts they establish are recorded
 * below, read by the build's later tasks.
 *
 * The second block runs the feature end to end through Orbit's adapters (and, for /loop and Stop, its supervisor).
 *
 * Facts (all three passed on 2026-12-03 against claude 2.1.319, codex 0.173.0-alpha.4.1 and agy 1.5.23):
 *
 * 1. Codex: a running turn keeps the skill it started with: with its `{type:'skill', name, path}` input pointing into
 *    R1, the turn answered with R1's skill after another connection switched extraRoots to R2 (its `sleep 5` finished
 *    after the switch); the new roots apply server-wide from then on (skills/list shows only them).
 *    skills/list reports the skill's realpath (`/private/var/folders/...`, not `/var/folders/...`). Cheapest model
 *    by model/list's description: gpt-6-luna ("Fast and affordable").
 * 2. Antigravity: session/resume honors `additionalDirectories` in a fresh `agy acp` child after session/close: the
 *    first available_commands_update after the resume lists the injected skill, and `/probe-alpha hello` answers
 *    `ALPHA-7731 hello`. A session/new without the directory does not list it.
 * 3. Claude `/loop` works under `-p` stream-json:
 *    - `loop` is in the initialize control response's `commands`; `system/init` `terminal_slash_commands` was
 *      ["doctor", "color", "focus", "reload-plugins"] (loop is not terminal-only).
 *    - The first turn calls `ToolSearch` {query: "select:CronCreate"} (CronCreate is a deferred tool), then
 *      `CronCreate` {cron: every minute (star-slash-1 in the minute field), prompt: "say LOOP-TICK",
 *      recurring: true}. No can_use_tool request under --permission-mode auto.
 *    - CronCreate's tool_result: content is text ("Scheduled recurring job ac602d61 (Every minute). Next run: ...
 *      Session-only (not written to disk, dies when Claude exits). Auto-expires after 7 days. Use CronDelete to
 *      cancel sooner."); the record's `toolUseResult` is {id: "ac602d61", humanSchedule: "Every minute",
 *      recurring: true, durable: false, nextFireAt: <epoch ms>}. The job id field is `id`.
 *    - The scheduled turn runs in the same idle process with no user message from Orbit: the stream sends
 *      `command_lifecycle` {state: "started", wakeup_source: "schedule_wakeup", command_uuid}, then `system/init`,
 *      the assistant message ("LOOP-TICK") and a `result/success`. The transcript records the prompt as a user
 *      record with isMeta: true, promptSource: "system", wakeupSource: "schedule_wakeup", turnOrigin: "scheduled",
 *      whose uuid is the lifecycle message's command_uuid. The tick came 40 to 80 s after scheduling.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { PassThrough, Writable } from 'node:stream'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { forgetConversation } from '../../src/main/housekeeping/gemini'
import { lineSplitter } from '../../src/main/lines'
import type { OutsideSession } from '../../src/main/outside/sources/types'
import { SessionWatcher } from '../../src/main/outside/watcher'
import { dbPath } from '../../src/main/paths'
import { ClaudeAdapter } from '../../src/main/providers/claude/adapter'
import type { ChildLike } from '../../src/main/providers/common'
import { CodexAdapter } from '../../src/main/providers/codex/adapter'
import { readCodexServerRecord, stopCodexServer } from '../../src/main/providers/codex/server'
import { stopCodexWatcher } from '../../src/main/providers/codex/watcher'
import { FakeAdapter } from '../../src/main/providers/fake'
import { GeminiAdapter } from '../../src/main/providers/gemini/adapter'
import { skillInjector } from '../../src/main/skills/catalog'
import { openDb } from '../../src/main/store/db'
import { getRun, listEventsForRun } from '../../src/main/store/runs'
import { RunSupervisor } from '../../src/main/supervisor'
import { sleep } from '../../src/main/timeout'
import type { UserMessage } from '../../src/shared/attachments'
import { DEFAULT_MODEL } from '../../src/shared/models'
import { isObserved } from '../../src/shared/outside'
import { isActive } from '../../src/shared/status'
import type { NormalizedEvent, Provider, RequestAnswer } from '../../src/shared/types'
import { watcherDeps } from '../main/outside/fakeSources'
import { buildClaudeArgs } from '../../src/main/providers/claude/args'
import { claudeChildEnv, resolveClaudeBin } from '../../src/main/providers/claude/binary'
import { claudeProjectsDir, findTranscript } from '../../src/main/providers/claude/history'
import { controlRequest, controlResponse, userMessage, writeMessage } from '../../src/main/providers/claude/stream'
import { assertCodexBin, codexBinPath } from '../../src/main/providers/codex/binary'
import { connectWsLines } from '../../src/main/providers/codex/wsLines'
import type { ModelListResponse } from '../../src/main/providers/codex/protocol/v2/ModelListResponse'
import type { SkillsListResponse } from '../../src/main/providers/codex/protocol/v2/SkillsListResponse'
import type { ThreadStartResponse } from '../../src/main/providers/codex/protocol/v2/ThreadStartResponse'
import type { UserInput } from '../../src/main/providers/codex/protocol/v2/UserInput'
import { resolveGeminiBin } from '../../src/main/providers/gemini/binary'
import { JsonRpcClient } from '../../src/main/providers/jsonrpc'
import { probeAllows } from './probeApprovals'

/** The only command a probe skill runs (folder A's codex skill waits on it). */
const PROBE_COMMANDS = ['sleep 8']

/**
 * Whether a request (a tool call or approval prompt, any provider's shape) is a read of a probe skill's SKILL.md inside
 * one of `roots`, or a probe skill's own command, in its provider's operation with exactly its arguments (probeAllows):
 * the only requests a probe allows.
 */
const readsProbeSkill = (request: unknown, roots: readonly string[]): boolean => probeAllows(request, { roots, commands: PROBE_COMMANDS })

/**
 * The /loop probes' own requests, each with exactly its arguments: scheduling `say LOOP-TICK` every minute (and the
 * ToolSearch that loads CronCreate), listing and cancelling jobs, and a wakeup's stop.
 */
function loopToolAllowed(tool: unknown, input: Record<string, unknown> | undefined): boolean {
  const keys = Object.keys(input ?? {}).sort().join()
  if (tool === 'ToolSearch') return typeof input?.['query'] === 'string' && /^select:(CronCreate|CronDelete|CronList|ScheduleWakeup)(,(CronCreate|CronDelete|CronList|ScheduleWakeup))*$/.test(input['query']) && keys.split(',').every((k) => ['query', 'max_results'].includes(k))
  if (tool === 'CronCreate') return input?.['prompt'] === 'say LOOP-TICK' && typeof input['cron'] === 'string' && keys.split(',').every((k) => ['cron', 'prompt', 'recurring', 'durable'].includes(k))
  if (tool === 'CronDelete') return keys === 'id' && typeof input?.['id'] === 'string'
  if (tool === 'CronList') return keys === ''
  if (tool === 'ScheduleWakeup') return keys === 'stop' && input?.['stop'] === true
  return false
}

const ALPHA = 'ALPHA-7731'
const BETA = 'BETA-4402'
const GAMMA = 'GAMMA-5519'
/** A clientInfo name `pnpm codex:tidy` archives (TIDY_ORIGINATORS), so the threads left in temp folders are tidied. */
const PROBE_CLIENT = { name: 'orbit-probe', title: 'Orbit skills probe', version: '0.1.0' }

/** One test skill: `<parent>/<name>/SKILL.md`, answering `token` (and, when `withArgs`, the arguments after it). */
function writeSkill(parent: string, name: string, token: string, withArgs: boolean): string {
  const dir = join(parent, name)
  mkdirSync(dir, { recursive: true })
  const answer = withArgs
    ? `reply with exactly one line: ${token} followed by a space and the arguments you were given (if any), and nothing else`
    : `reply with exactly one line: ${token}, and nothing else`
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: An Orbit live probe skill. Use it only when it is explicitly invoked.\n---\n\nWhen this skill is invoked, ${answer}.\n`,
  )
  return dir
}

const folders: string[] = []
const temp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  folders.push(dir)
  return dir
}
const children: ChildProcessWithoutNullStreams[] = []
const start = (bin: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }) => {
  const child = spawn(bin, args, { ...opts, stdio: ['pipe', 'pipe', 'pipe'] })
  children.push(child)
  let stderr = ''
  child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString('utf8')).slice(-4000)))
  return { child, stderr: () => stderr }
}
const waitFor = (pred: () => boolean, timeout: number) => vi.waitFor(() => expect(pred()).toBe(true), { timeout, interval: 250 })

describe.skipIf(process.env['ORBIT_LIVE'] !== '1')('skills and commands (live probes)', () => {
  afterAll(() => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    for (const dir of folders) rmSync(dir, { recursive: true, force: true })
  })

  // Codex: skills/extraRoots/set is one list for the whole app-server process, last write wins. Orbit sets a session's
  // own roots right before each turn/start, so a turn must keep the skill it started with when another session sets
  // other roots while it runs.
  it('codex keeps a running turn\'s skills when another connection sets other roots', { timeout: 240_000 }, async () => {
    const bin = codexBinPath()
    assertCodexBin(bin)
    const folder = temp('orbit-live-skills-codex-')
    const r1 = temp('orbit-live-skills-r1-')
    const r2 = temp('orbit-live-skills-r2-')
    writeSkill(r1, 'probe-beta', BETA, false)
    writeSkill(r2, 'probe-alpha', ALPHA, true)
    // A short socket path (macOS caps a Unix socket path near 104 bytes); never Orbit's own socket.
    const sockDir = `/tmp/ob-${randomBytes(4).toString('hex')}`
    mkdirSync(sockDir)
    folders.push(sockDir)
    const sock = join(sockDir, 'c.sock')
    const server = start(bin, ['app-server', '--listen', `unix://${sock}`], { cwd: folder })
    await waitFor(() => existsSync(sock), 15_000)

    const notes: { conn: string; method: string; params: any; at: number }[] = []
    // Requests the probe does not handle (it asks for none): any fails the test.
    const unexpected: string[] = []
    const client = async (conn: string) => {
      const lines = await connectWsLines(sock)
      const rpc = new JsonRpcClient(lines.stdout, lines.stdin, `codex app-server (${conn})`)
      rpc.onNotification = (method, params) => notes.push({ conn, method, params, at: Date.now() })
      rpc.onServerRequest = (id, method) => {
        console.log(`codex probe: unexpected server request ${method} on ${conn}, declined`)
        unexpected.push(`${method} on ${conn}`)
        rpc.respondError(id, -32601, `the probe does not handle ${method}`)
      }
      await rpc.request('initialize', { clientInfo: PROBE_CLIENT, capabilities: { experimentalApi: true, requestAttestation: false } })
      rpc.notify('initialized')
      return { rpc, close: lines.close }
    }
    const a = await client('A')
    const b = await client('B')
    let threadId: string | undefined
    try {
      const models = (await a.rpc.request('model/list', {})) as ModelListResponse
      const model = models.data.find((m) => !m.hidden && /affordable/i.test(m.description))
      if (!model) throw new Error(`no model/list entry reads as the cheapest: ${models.data.map((m) => `${m.id} (${m.description})`).join('; ')}`)
      console.log(`codex probe model: ${model.id} (${model.description})`)

      await a.rpc.request('skills/extraRoots/set', { extraRoots: [r1] })
      const listed = (await a.rpc.request('skills/list', { cwds: [folder], forceReload: true })) as SkillsListResponse
      const beta = listed.data.flatMap((e) => e.skills).find((s) => s.name === 'probe-beta')
      expect(beta, 'skills/list lists probe-beta from R1').toBeDefined()
      console.log(`codex probe: skills/list path for probe-beta: ${beta!.path}`)
      expect(beta!.path).toBe(join(realpathSync(r1), 'probe-beta', 'SKILL.md'))

      threadId = ((await a.rpc.request('thread/start', { cwd: folder, model: model.id, approvalPolicy: 'never', sandbox: 'workspace-write' })) as ThreadStartResponse).thread.id
      const input: UserInput[] = [
        { type: 'skill', name: 'probe-beta', path: beta!.path },
        { type: 'text', text: 'First run the shell command `sleep 5` and wait for it to finish. Then answer as the probe-beta skill says.', text_elements: [] },
      ]
      await a.rpc.request('turn/start', { threadId, input })
      const of = (method: string) => notes.filter((n) => n.conn === 'A' && n.method === method && n.params?.threadId === threadId)
      await waitFor(() => of('turn/started').length > 0, 60_000)
      await b.rpc.request('skills/extraRoots/set', { extraRoots: [r2] })
      const switchedAt = Date.now()
      console.log('codex probe: B set extraRoots to R2 while the turn ran')
      await waitFor(() => of('turn/completed').length > 0, 180_000)

      const turn = of('turn/completed')[0]!.params.turn
      const items = of('item/completed').map((n) => ({ ...n.params.item, at: n.at }))
      console.log('codex probe turn:', turn.status, 'items:', items.map((i) => i.type).join(', '))
      console.log('codex probe user message item:', JSON.stringify(items.find((i) => i.type === 'userMessage')).slice(0, 1000))
      expect(turn.status).toBe('completed')
      // The sleep ran past B's write, so the answer came after the switch.
      const sleep = items.find((i) => i.type === 'commandExecution' && /sleep 5/.test(String(i.command)))
      expect(sleep, 'the turn ran `sleep 5`').toBeDefined()
      expect(sleep!.at).toBeGreaterThan(switchedAt)
      const answer = items.filter((i) => i.type === 'agentMessage').at(-1)?.text ?? ''
      console.log('codex probe answer:', answer)
      expect(answer).toContain(BETA)

      // B's write took: the server now lists R2's skill, not R1's.
      const after = (await b.rpc.request('skills/list', { cwds: [folder], forceReload: true })) as SkillsListResponse
      const names = after.data.flatMap((e) => e.skills).map((s) => s.name)
      expect(names).toContain('probe-alpha')
      expect(names).not.toContain('probe-beta')
      expect(unexpected).toEqual([])
    } finally {
      if (threadId) await a.rpc.request('thread/archive', { threadId }).catch((err) => console.log(`codex probe: archive failed: ${err}`))
      a.close()
      b.close()
      server.child.kill('SIGTERM')
      if (server.child.exitCode !== null && server.child.exitCode !== 0) console.log('codex app-server stderr:', server.stderr())
    }
  })

  // Antigravity: Orbit resumes a session (session/resume) in a fresh `agy acp` child after the old one ended, so the
  // skills it injects (additionalDirectories) must apply to a resumed session, not only a new one.
  it('agy session/resume honors additionalDirectories', { timeout: 240_000 }, async () => {
    const bin = await resolveGeminiBin()
    const folder = temp('orbit-live-skills-agy-')
    const d = temp('orbit-live-skills-d-')
    // A real copy: agy ignores symlinked skill folders.
    writeSkill(join(d, '.agents', 'skills'), 'probe-alpha', ALPHA, true)

    const updates: { sessionId: string; update: any }[] = []
    const unexpected: string[] = []
    const acp = async () => {
      const proc = start(bin, ['acp', '--disable-telemetry'], { cwd: tmpdir() })
      const rpc = new JsonRpcClient(proc.child.stdout, proc.child.stdin, 'agy acp')
      rpc.onNotification = (method, params: any) => {
        if (method === 'session/update' && typeof params?.sessionId === 'string') updates.push({ sessionId: params.sessionId, update: params.update })
      }
      // Only a read of the probe skill's SKILL.md in this test's temp folders is allowed (once); anything else is
      // refused and fails the test.
      rpc.onServerRequest = (id, method, params: any) => {
        const allow =
          method === 'session/request_permission' && readsProbeSkill(params?.toolCall, [folder, d])
            ? (params?.options ?? []).find((o: any) => o.kind === 'allow_once')
            : undefined
        if (allow) return rpc.respond(id, { outcome: { outcome: 'selected', optionId: allow.optionId } })
        unexpected.push(`${method} ${JSON.stringify(params?.toolCall ?? params).slice(0, 300)}`)
        rpc.respondError(id, -32601, `the probe does not handle ${method}`)
      }
      await rpc.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: PROBE_CLIENT,
      })
      return { rpc, proc }
    }
    const commands = (sessionId: string, from: number) =>
      updates
        .slice(from)
        .filter((u) => u.sessionId === sessionId && u.update?.sessionUpdate === 'available_commands_update')
        .flatMap((u) => (u.update.availableCommands ?? []).map((c: { name: string }) => c.name))
    const prompt = async (rpc: JsonRpcClient, sessionId: string, text: string) => {
      const from = updates.length
      const res = (await rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })) as { stopReason?: string }
      const answer = updates
        .slice(from)
        .filter((u) => u.sessionId === sessionId && u.update?.sessionUpdate === 'agent_message_chunk' && u.update.content?.type === 'text')
        .map((u) => u.update.content.text)
        .join('')
      console.log(`agy probe: "${text}" -> ${res.stopReason}: ${answer}`)
      return answer
    }

    let sessionId: string | undefined
    try {
      const first = await acp()
      sessionId = ((await first.rpc.request('session/new', { cwd: folder, mcpServers: [] })) as { sessionId: string }).sessionId
      await waitFor(() => commands(sessionId!, 0).length > 0, 30_000)
      expect(commands(sessionId, 0), 'a session without the directory has no probe-alpha').not.toContain('probe-alpha')
      expect(await prompt(first.rpc, sessionId, 'Reply with exactly: AGY-FIRST')).toContain('AGY-FIRST')
      await first.rpc.request('session/close', { sessionId })
      first.proc.child.kill('SIGTERM')

      const second = await acp()
      const from = updates.length
      await second.rpc.request('session/resume', { sessionId, cwd: folder, mcpServers: [], additionalDirectories: [d] })
      await waitFor(() => commands(sessionId!, from).length > 0, 30_000)
      const resumed = commands(sessionId, from)
      console.log(`agy probe: commands after resume: ${resumed.join(', ')}`)
      expect(resumed).toContain('probe-alpha')
      expect(await prompt(second.rpc, sessionId, '/probe-alpha hello')).toContain(`${ALPHA} hello`)
      expect(unexpected).toEqual([])
      second.proc.child.kill('SIGTERM')
    } finally {
      if (sessionId) await forgetConversation(bin, sessionId).catch((err) => console.log(`agy probe: could not remove ${sessionId}: ${err}`))
    }
  })

  // Claude: `/loop` schedules a recurring prompt; Orbit drives `claude -p` over stream-json, so the command must be
  // offered there, and the scheduled turns must run in the same process with no new user message.
  it('claude /loop under stream-json schedules and records a loop', { timeout: 300_000 }, async () => {
    const bin = await resolveClaudeBin()
    const folder = temp('orbit-live-skills-claude-')
    const sessionId = randomUUID()
    const args = buildClaudeArgs({ runId: 'live-loop', folder, model: 'haiku', permissionProfile: 'auto', nativeRef: sessionId }, { resume: false })
    const proc = start(bin, args, { cwd: folder, env: claudeChildEnv() })
    const msgs: any[] = []
    const unexpected: string[] = []
    proc.child.stdout.on(
      'data',
      lineSplitter((line) => {
        let m: any
        try {
          m = JSON.parse(line)
        } catch {
          return
        }
        msgs.push(m)
        // Only the loop's own scheduling tools are allowed; any other request is refused and fails the test.
        if (m.type === 'control_request' && m.request?.subtype === 'can_use_tool') {
          if (loopToolAllowed(m.request.tool_name, m.request.input)) {
            console.log(`claude probe: allowed ${m.request.tool_name}`)
            writeMessage(proc.child.stdin, controlResponse(m.request_id, { behavior: 'allow', updatedInput: m.request.input }))
          } else {
            unexpected.push(`${m.request.tool_name} ${JSON.stringify(m.request.input).slice(0, 300)}`)
            writeMessage(proc.child.stdin, controlResponse(m.request_id, { behavior: 'deny', message: 'the probe allows only the loop tools' }))
          }
        }
      }),
    )
    try {
      writeMessage(proc.child.stdin, controlRequest('init', { subtype: 'initialize' }))
      await waitFor(() => msgs.some((m) => m.type === 'control_response' && m.response?.request_id === 'init'), 60_000)
      const init = msgs.find((m) => m.type === 'control_response' && m.response?.request_id === 'init').response
      const initCommands: string[] = (init.response?.commands ?? []).map((c: { name: string }) => c.name)
      console.log(`claude probe: initialize commands: ${initCommands.join(', ')}`)
      expect(initCommands).toContain('loop')

      writeMessage(proc.child.stdin, userMessage('/loop 1m say LOOP-TICK'))
      const results = () => msgs.filter((m) => m.type === 'result')
      await waitFor(() => results().length >= 1, 120_000)
      const sysInit = msgs.find((m) => m.type === 'system' && m.subtype === 'init')
      console.log(`claude probe: system/init slash_commands: ${(sysInit?.slash_commands ?? []).join(', ')}`)
      console.log(`claude probe: system/init terminal_slash_commands: ${JSON.stringify(sysInit?.terminal_slash_commands)}`)
      console.log('claude probe: first result:', JSON.stringify(results()[0]).slice(0, 600))

      // The transcript records the scheduling tool call and its result.
      const transcriptPath = await findTranscript(claudeProjectsDir(), sessionId)
      expect(transcriptPath, 'the session has a transcript').not.toBeNull()
      const transcript = () =>
        readFileSync(transcriptPath!, 'utf8')
          .split('\n')
          .filter(Boolean)
          // A torn last line (Claude mid-write) is skipped, not thrown on.
          .flatMap((l) => {
            try {
              return [JSON.parse(l)]
            } catch {
              return []
            }
          })
      const toolUses = transcript().flatMap((r) =>
        r.type === 'assistant' && Array.isArray(r.message?.content) ? r.message.content.filter((c: any) => c.type === 'tool_use') : [],
      )
      console.log('claude probe: tool_use calls:', JSON.stringify(toolUses.map((t: any) => ({ name: t.name, input: t.input }))))
      const toolResults = transcript().flatMap((r) =>
        r.type === 'user' && Array.isArray(r.message?.content)
          ? r.message.content.filter((c: any) => c.type === 'tool_result').map((c: any) => ({ ...c, toolUseResult: r.toolUseResult }))
          : [],
      )
      console.log('claude probe: tool results:', JSON.stringify(toolResults).slice(0, 2000))
      expect(toolUses.map((t: any) => t.name)).toContain('CronCreate')

      // A second turn runs on the schedule, with no new user message from Orbit.
      const firstResultAt = msgs.indexOf(results()[0])
      await waitFor(() => results().length >= 2, 150_000)
      const secondResultAt = msgs.indexOf(results()[1])
      console.log(
        'claude probe: stream messages between the results:',
        msgs
          .slice(firstResultAt + 1, secondResultAt + 1)
          .map((m) => `${m.type}${m.subtype ? `/${m.subtype}` : ''}`)
          .join(', '),
      )
      // The second turn is the schedule's: a schedule wakeup starts it, so an immediate one-off run cannot pass.
      const wakeupAt = msgs.findIndex((m, i) => i > firstResultAt && m.type === 'command_lifecycle' && m.wakeup_source === 'schedule_wakeup')
      console.log('claude probe: schedule wakeup message:', JSON.stringify(msgs[wakeupAt]).slice(0, 1000))
      expect(wakeupAt, 'a schedule_wakeup command_lifecycle message after the first result').toBeGreaterThan(firstResultAt)
      expect(wakeupAt, 'the wakeup comes before the second result').toBeLessThan(secondResultAt)
      expect(unexpected).toEqual([])
      const tick = msgs
        .slice(wakeupAt + 1, secondResultAt)
        .filter((m) => m.type === 'assistant')
        .flatMap((m) => (Array.isArray(m.message?.content) ? m.message.content : []))
        .filter((c: any) => c.type === 'text')
        .map((c: any) => c.text)
        .join('')
      console.log('claude probe: scheduled turn answer:', tick)
      const tickRecords = transcript().filter((r) => r.type === 'user' && typeof r.message?.content === 'string' && /LOOP-TICK/.test(r.message.content))
      console.log('claude probe: transcript user records naming LOOP-TICK:', JSON.stringify(tickRecords).slice(0, 2000))
      expect(tick).toContain('LOOP-TICK')
    } finally {
      proc.child.kill('SIGTERM')
    }
  })
})

/**
 * End to end through Orbit's adapters, with the real injection (skillInjector) and the real CLIs, each in fresh temp
 * folders. Skills are discovered from a temp home per test (`skillHome`), never the developer's, and the data root is a
 * temp one (tests/live/setup.ts). Cheapest models: Claude Haiku, Codex the one model/list calls affordable, agy's
 * default.
 */
describe.skipIf(process.env['ORBIT_LIVE'] !== '1')('skills and commands through the adapters (live)', () => {
  const MIN = 60_000
  const HAIKU = 'claude-haiku-5-5'
  // Its own folders: the probes' cleanup runs when their block ends, before these tests run.
  const own: string[] = []
  const temp = (prefix: string) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
    own.push(dir)
    return dir
  }
  afterAll(() => {
    for (const dir of own) rmSync(dir, { recursive: true, force: true })
  })
  let skillHome = ''
  const freshHome = () => (skillHome = temp('orbit-live-skills-home-'))
  // The app's injector, its built-ins read from a settings table of its own (Claude's seed until a list is saved).
  const injectDb = openDb(':memory:')
  const injectFor = (provider: Provider) => (folder: string) => skillInjector(injectDb, provider, skillHome)(folder)
  /** A message as the composer builds one for a listed command: its text, and the command it calls. */
  const call = (name: string, args: string): UserMessage => ({ text: `/${name} ${args}`, images: [], command: { name, args } })

  /**
   * Every event of an adapter's runs. Only a read of a probe skill's SKILL.md in these temp folders (or Orbit's
   * injection folders under this file's data root) is approved, once; any other request is declined and recorded in
   * `unexpected`, which each test asserts empty.
   */
  function record(adapter: { onEvent(cb: (runId: string, e: NormalizedEvent) => void): unknown; answer(runId: string, id: string, a: RequestAnswer): Promise<void> }) {
    const events = new Map<string, NormalizedEvent[]>()
    const unexpected: string[] = []
    adapter.onEvent((runId, e) => {
      if (!events.has(runId)) events.set(runId, [])
      events.get(runId)!.push(e)
      if (e.type !== 'request.opened') return
      const roots = [...own, process.env['ORBIT_HOME'] ?? '/nonexistent']
      const allowed = e.kind === 'approval' && readsProbeSkill(e.prompt, roots)
      const said = JSON.stringify(e.prompt).slice(0, 300)
      if (allowed) console.log(`live skills: ${runId} asked to read a probe skill, allowed once: ${said}`)
      else unexpected.push(`${runId} ${e.kind}: ${said}`)
      const answer: RequestAnswer = e.kind === 'approval' ? { kind: 'approval', decision: allowed ? 'accept' : 'decline' } : { kind: 'question', answers: {} }
      void adapter.answer(runId, e.providerRequestId, answer).catch((err) => console.log(`live skills: answer failed: ${err}`))
    })
    const of = (runId: string) => events.get(runId) ?? []
    const types = (runId: string) => of(runId).map((e) => e.type).filter((t) => t !== 'heartbeat')
    const ended = (runId: string, n: number) => types(runId).filter((t) => t === 'turn.completed').length >= n || types(runId).includes('run.failed')
    /** The assistant's text from event `from` on: its final messages, or every chunk when it marks none final (agy). */
    const answer = (runId: string, from = 0) => {
      const said = of(runId).slice(from).flatMap((e) => (e.type === 'message' && e.role === 'assistant' ? [e] : []))
      const finals = said.filter((e) => e.final)
      return (finals.length ? finals : said).map((e) => e.text).join('')
    }
    const failures = (runId: string) => of(runId).flatMap((e) => (e.type === 'run.failed' ? [e.message] : []))
    return { of, types, ended, answer, failures, unexpected }
  }

  describe('claude', () => {
    const claude = new ClaudeAdapter({ injectSkills: injectFor('claude') })
    const seen = record(claude)
    const runs: string[] = []
    afterAll(async () => {
      for (const runId of runs) await claude.stop(runId)
      await claude.dispose()
    })

    it('claude runs a skill only Codex reads', { timeout: 240_000 }, async () => {
      freshHome()
      writeSkill(join(skillHome, '.codex', 'skills'), 'probe-beta', BETA, false)
      const folder = temp('orbit-live-skills-claude-')
      const runId = 'live-skills-claude-beta'
      runs.push(runId)
      await claude.start({ runId, folder, model: HAIKU, permissionProfile: 'auto' }, call('probe-beta', 'hello'))
      await waitFor(() => seen.ended(runId, 1), 180_000)
      console.log('live claude beta:', seen.types(runId).join(', '), '->', seen.answer(runId))
      expect(seen.failures(runId)).toEqual([])
      expect(seen.unexpected).toEqual([])
      expect(seen.answer(runId)).toContain(BETA)
      expect((await claude.commands(runId))?.map((c) => c.name)).toContain('probe-beta')
    })

    // The child scans its injection folder only at launch: a skill made after it started reaches the next turn because
    // the adapter has the CLI reload its skills, in the same child.
    it('a skill made mid-session runs on the next turn, through a reload in the same child', { timeout: 300_000 }, async () => {
      freshHome()
      const folder = temp('orbit-live-skills-claude-mid-')
      const runId = 'live-skills-claude-mid'
      runs.push(runId)
      await claude.start({ runId, folder, model: HAIKU, permissionProfile: 'auto' }, { text: 'Reply with exactly: READY', images: [] })
      await waitFor(() => seen.ended(runId, 1), 180_000)
      expect(seen.answer(runId)).toContain('READY')
      expect((await claude.commands(runId))?.map((c) => c.name)).not.toContain('probe-gamma')
      const pids = [...claude.ownPids()]

      // Made in the repo's .agents/skills, as Codex would make it: foreign to Claude, so injected.
      writeSkill(join(folder, '.agents', 'skills'), 'probe-gamma', GAMMA, true)
      const from = seen.of(runId).length
      await claude.send(runId, call('probe-gamma', 'hello'))
      await waitFor(() => seen.ended(runId, 2), 180_000)
      console.log('live claude mid-session:', seen.types(runId).join(', '), '->', seen.answer(runId, from))
      expect(seen.failures(runId)).toEqual([])
      expect(seen.unexpected).toEqual([])
      expect(seen.answer(runId, from)).toContain(`${GAMMA} hello`)
      expect((await claude.commands(runId))?.map((c) => c.name)).toContain('probe-gamma')
      // The same child answered: no new process was started for the send.
      expect([...claude.ownPids()]).toEqual(pids)
    })
  })

  describe('codex', () => {
    const codex = new CodexAdapter({ injectSkills: injectFor('codex') })
    const seen = record(codex)
    const threads: string[] = []
    let model = ''
    beforeAll(async () => {
      const models = await codex.call<ModelListResponse>('model/list', {})
      const cheapest = models.data.find((m) => !m.hidden && /affordable/i.test(m.description))
      if (!cheapest) throw new Error(`no model/list entry reads as the cheapest: ${models.data.map((m) => `${m.id} (${m.description})`).join('; ')}`)
      model = cheapest.id
      console.log(`live codex model: ${model} (${cheapest.description})`)
    })
    afterAll(async () => {
      for (const threadId of threads) await codex.call('thread/archive', { threadId }).catch((err) => console.log(`live codex: archive ${threadId} failed: ${err}`))
      await codex.dispose()
      // This file's data root holds the app-server and watcher these tests started: both are stopped.
      const server = readCodexServerRecord()
      await stopCodexWatcher()
      await stopCodexServer()
      if (server) console.log(`live codex: stopped the app-server these tests started (pid ${server.pid})`)
    })

    it('codex runs a skill only Claude reads', { timeout: 240_000 }, async () => {
      freshHome()
      writeSkill(join(skillHome, '.claude', 'skills'), 'probe-alpha', ALPHA, true)
      const folder = temp('orbit-live-skills-codex-')
      const runId = 'live-skills-codex-alpha'
      const { nativeRef } = await codex.start({ runId, folder, model, permissionProfile: 'auto' }, call('probe-alpha', 'hello'))
      threads.push(nativeRef)
      await waitFor(() => seen.ended(runId, 1), 180_000)
      console.log('live codex alpha:', seen.types(runId).join(', '), '->', seen.answer(runId))
      expect(seen.failures(runId)).toEqual([])
      expect(seen.unexpected).toEqual([])
      expect(seen.answer(runId)).toContain(`${ALPHA} hello`)
    })

    // extraRoots is one list for the whole app-server: each session sets its own folder's right before its turn, and a
    // running turn keeps the skills it started with. Both folders have a skill of the same name with its own token.
    it('two codex sessions in different folders each see only their own repo skills', { timeout: 300_000 }, async () => {
      freshHome()
      const a = temp('orbit-live-skills-codex-a-')
      const b = temp('orbit-live-skills-codex-b-')
      const skillA = join(a, '.claude', 'skills', 'probe-repo')
      mkdirSync(skillA, { recursive: true })
      writeFileSync(
        join(skillA, 'SKILL.md'),
        `---\nname: probe-repo\ndescription: Folder A's Orbit live probe skill. Use it only when it is explicitly invoked.\n---\n\nWhen this skill is invoked, first run the shell command \`sleep 8\` and wait for it to finish, then reply with exactly one line: ${ALPHA} followed by a space and the arguments you were given, and nothing else.\n`,
      )
      const skillB = join(b, '.claude', 'skills', 'probe-repo')
      mkdirSync(skillB, { recursive: true })
      writeFileSync(
        join(skillB, 'SKILL.md'),
        `---\nname: probe-repo\ndescription: Folder B's Orbit live probe skill. Use it only when it is explicitly invoked.\n---\n\nWhen this skill is invoked, reply with exactly one line: ${BETA} followed by a space and the arguments you were given, and nothing else.\n`,
      )

      const started = await codex.start({ runId: 'live-skills-codex-a', folder: a, model, permissionProfile: 'auto' }, call('probe-repo', 'from-a'))
      threads.push(started.nativeRef)
      await waitFor(() => seen.types('live-skills-codex-a').includes('turn.started'), 60_000)
      // B sets the server's roots to its own folder while A's turn runs.
      const other = await codex.start({ runId: 'live-skills-codex-b', folder: b, model, permissionProfile: 'auto' }, call('probe-repo', 'from-b'))
      threads.push(other.nativeRef)
      expect(seen.ended('live-skills-codex-a', 1), "A's turn still runs when B's starts").toBe(false)
      await waitFor(() => seen.ended('live-skills-codex-a', 1) && seen.ended('live-skills-codex-b', 1), 240_000)

      const answerA = seen.answer('live-skills-codex-a')
      const answerB = seen.answer('live-skills-codex-b')
      console.log('live codex A:', seen.types('live-skills-codex-a').join(', '), '->', answerA)
      console.log('live codex B:', seen.types('live-skills-codex-b').join(', '), '->', answerB)
      expect(seen.failures('live-skills-codex-a')).toEqual([])
      expect(seen.failures('live-skills-codex-b')).toEqual([])
      expect(answerA).toContain(`${ALPHA} from-a`)
      expect(answerA).not.toContain(BETA)
      expect(answerB).toContain(`${BETA} from-b`)
      expect(answerB).not.toContain(ALPHA)
      // Each session's command list has its own folder's skill (by its description), not the other's.
      const descriptions = async (runId: string) => (await codex.commands(runId))?.filter((c) => c.name === 'probe-repo').map((c) => c.description)
      expect(await descriptions('live-skills-codex-a')).toEqual([expect.stringContaining("Folder A's")])
      expect(await descriptions('live-skills-codex-b')).toEqual([expect.stringContaining("Folder B's")])
      expect(seen.unexpected).toEqual([])
    })

    // TOOL-43: a turn/start past its deadline may still land under the roots it was sent with. Meanwhile a session in
    // the same folder sends and lists at once, without setting the roots again; another folder's list fails at once (the
    // catalog lists from disk), and its turn waits for the landing. The late turn is made by holding the app-server's
    // answer to the first turn/start, and every line about its thread, until those checks are done.
    it('during a landing, the same folder sends and lists at once; another folder waits (TOOL-43)', { timeout: 420_000 }, async () => {
      freshHome()
      const a = temp('orbit-live-landing-a-')
      const b = temp('orbit-live-landing-b-')
      for (const [folder, who, token] of [[a, "Folder A's", ALPHA], [b, "Folder B's", BETA]] as const) {
        const dir = join(folder, '.claude', 'skills', 'probe-repo')
        mkdirSync(dir, { recursive: true })
        writeFileSync(
          join(dir, 'SKILL.md'),
          `---\nname: probe-repo\ndescription: ${who} Orbit live probe skill. Use it only when it is explicitly invoked.\n---\n\nWhen this skill is invoked, reply with exactly one line: ${token} followed by a space and the arguments you were given, and nothing else.\n`,
        )
      }

      /**
       * The roots of each skills/extraRoots/set Orbit sent, the thread of each turn/start, and the lines about the first
       * turn held back until `release`.
       */
      const sets: string[][] = []
      const starts: string[] = []
      const gate = { threadId: '', id: undefined as unknown, open: false, held: [] as string[] }
      const out = new PassThrough()
      const release = () => {
        gate.open = true
        if (!out.writableEnded) for (const line of gate.held.splice(0)) out.write(`${line}\n`)
      }
      type Line = { id?: unknown; method?: string; params?: { threadId?: string; extraRoots?: string[] } }
      const parse = (line: string): Line => {
        try {
          return JSON.parse(line) as Line
        } catch {
          return {} // not a line of JSON
        }
      }
      const callTimeoutMs = 30_000
      /** The injection folder Orbit set as roots, by working folder. */
      const injected = new Map<string, string>()
      const codexHere = new CodexAdapter({
        injectSkills: async (folder) => {
          const injection = await injectFor('codex')(folder)
          injected.set(folder, injection.dir)
          return injection
        },
        callTimeoutMs,
        spawn: (bin, args) => {
          const { child } = start(bin, args, { cwd: a })
          child.stdout.on(
            'data',
            lineSplitter((line) => {
              const m = parse(line)
              const about = gate.threadId !== '' && (m.params?.threadId === gate.threadId || (m.method === undefined && m.id === gate.id))
              if (about && !gate.open) gate.held.push(line)
              else out.write(`${line}\n`)
            }),
          )
          child.stdout.on('end', () => out.end())
          const sent = lineSplitter((line) => {
            const m = parse(line)
            if (m.method === 'turn/start') starts.push(m.params?.threadId ?? '')
            if (m.method === 'skills/extraRoots/set') sets.push(m.params?.extraRoots ?? [])
            if (m.method === 'turn/start' && gate.threadId === '') Object.assign(gate, { threadId: m.params?.threadId, id: m.id })
          })
          const stdin = new Writable({
            write(chunk: Buffer, _enc, done) {
              sent(chunk)
              child.stdin.write(chunk, done)
            },
            final(done) {
              child.stdin.end(done)
            },
          })
          const like = {
            stdin,
            stdout: out,
            stderr: child.stderr,
            pid: child.pid,
            on(event: string, cb: (...args: any[]) => void) {
              child.on(event, cb)
              return like
            },
            kill: (signal?: NodeJS.Signals) => child.kill(signal),
          }
          return like as unknown as ChildLike
        },
      })
      const seenHere = record(codexHere)
      try {
        let firstSettled = false
        const first = codexHere.start({ runId: 'live-landing-a1', folder: a, model, permissionProfile: 'auto' }, call('probe-repo', 'first')).finally(() => (firstSettled = true))
        const firstFailed = expect(first).rejects.toThrow(/did not respond to turn\/start/)
        await waitFor(() => gate.threadId !== '', 60_000)
        await sleep(callTimeoutMs + 2000)
        // Past its deadline, the first turn's send waits for it to land.
        expect(firstSettled).toBe(false)
        expect(sets).toEqual([[injected.get(a)]])

        let t0 = Date.now()
        const second = await codexHere.start({ runId: 'live-landing-a2', folder: a, model, permissionProfile: 'auto' }, call('probe-repo', 'second'))
        console.log(`live landing: same-folder start answered in ${Date.now() - t0} ms`)
        expect(Date.now() - t0).toBeLessThan(callTimeoutMs)
        t0 = Date.now()
        const listed = await codexHere.folderCommands(a)
        console.log(`live landing: same-folder list in ${Date.now() - t0} ms`)
        expect(listed.filter((c) => c.name === 'probe-repo').map((c) => c.description)).toEqual([expect.stringContaining("Folder A's")])
        t0 = Date.now()
        await expect(codexHere.folderCommands(b)).rejects.toThrow(/still landing/)
        expect(Date.now() - t0).toBeLessThan(5000)
        expect(sets).toHaveLength(1)
        await waitFor(() => seenHere.ended('live-landing-a2', 1), 180_000)
        expect(seenHere.answer('live-landing-a2')).toContain(`${ALPHA} second`)

        // Another folder's turn waits for the landing.
        let otherStarted = false
        const other = codexHere.start({ runId: 'live-landing-b', folder: b, model, permissionProfile: 'auto' }, call('probe-repo', 'other')).finally(() => (otherStarted = true))
        await sleep(5000)
        expect(otherStarted).toBe(false)
        // Only A's two turns were started: B's waits.
        expect(starts).toEqual([gate.threadId, second.nativeRef])
        expect(sets).toHaveLength(1)

        release()
        await firstFailed
        await other
        await waitFor(() => seenHere.ended('live-landing-a1', 1) && seenHere.ended('live-landing-b', 1), 180_000)
        console.log('live landing a1:', seenHere.types('live-landing-a1').join(', '), '->', seenHere.answer('live-landing-a1'))
        console.log('live landing b:', seenHere.types('live-landing-b').join(', '), '->', seenHere.answer('live-landing-b'))
        expect(seenHere.answer('live-landing-a1')).toContain(`${ALPHA} first`)
        expect(seenHere.answer('live-landing-b')).toContain(`${BETA} other`)
        expect(seenHere.answer('live-landing-b')).not.toContain(ALPHA)
        // B's roots were set only once A's turn landed.
        expect(sets).toHaveLength(2)
        expect(seenHere.unexpected).toEqual([])
      } finally {
        release()
        // Every thread these runs started, whether or not its start succeeded.
        const here = ['live-landing-a1', 'live-landing-a2', 'live-landing-b'].flatMap((runId) => seenHere.of(runId).flatMap((e) => (e.type === 'run.started' ? [e.nativeRef] : [])))
        for (const threadId of here) await codexHere.call('thread/archive', { threadId }).catch((err) => console.log(`live landing: archive ${threadId} failed: ${err}`))
        await codexHere.dispose()
      }
    })
  })

  describe('antigravity', () => {
    const gemini = new GeminiAdapter({ toollessHome: temp('orbit-live-skills-agy-home-'), injectSkills: injectFor('gemini') })
    const seen = record(gemini)
    const sessions: string[] = []
    afterAll(async () => {
      gemini.dispose()
      const bin = await resolveGeminiBin()
      for (const id of sessions) await forgetConversation(bin, id).catch((err) => console.log(`live agy: could not remove ${id}: ${err}`))
    })

    it('antigravity runs a skill only Claude reads', { timeout: 240_000 }, async () => {
      freshHome()
      writeSkill(join(skillHome, '.claude', 'skills'), 'probe-alpha', ALPHA, true)
      const folder = temp('orbit-live-skills-agy-')
      const runId = 'live-skills-agy-alpha'
      const { nativeRef } = await gemini.start({ runId, folder, model: DEFAULT_MODEL.gemini.model, permissionProfile: 'auto' }, call('probe-alpha', 'hello'))
      sessions.push(nativeRef)
      await waitFor(() => seen.ended(runId, 1), 180_000)
      console.log('live agy alpha:', seen.types(runId).join(', '), '->', seen.answer(runId))
      expect(seen.failures(runId)).toEqual([])
      expect(seen.unexpected).toEqual([])
      expect(seen.answer(runId)).toContain(`${ALPHA} hello`)
      expect((await gemini.commands(runId))?.map((c) => c.name)).toContain('probe-alpha')
    })
  })

  // /loop on Claude through Orbit's supervisor: Stop has Claude cancel the loop's jobs, the run stays Orbit's (its
  // record, read by the real watcher, is not read as continued elsewhere), and a resume does not bring the loop back.
  it('claude /loop then Stop ends the loop for good', { timeout: 600_000 }, async () => {
    freshHome()
    const folder = temp('orbit-live-skills-loop-')
    const db = openDb(dbPath())
    // Idle children are kept far past the window watched below, so a tick could fire if the loop were still there.
    const claude = new ClaudeAdapter({ injectSkills: injectFor('claude'), idleTimeoutMs: 20 * MIN })
    const sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), dot: new FakeAdapter('dot') }, () => {})
    const turnStarts: number[] = []
    let runId = ''
    claude.onEvent((id, e) => {
      if (id === runId && e.type === 'turn.started') turnStarts.push(Date.now())
    })
    const settled = async (id: string) => {
      await vi.waitFor(() => expect(isActive(getRun(db, id)!.status)).toBe(false), { timeout: 180_000, interval: 500 })
      return getRun(db, id)!
    }
    const scanOwnRecord = async (nativeRef: string) => {
      const history = await claude.readHistory(nativeRef)
      const listed: OutsideSession = {
        provider: 'claude',
        nativeRef,
        folder,
        title: null,
        firstMessage: '/loop 1m say LOOP-TICK',
        lastActivityAt: history?.lastActivityAt ? Date.parse(history.lastActivityAt) : Date.now(),
        startedIn: 'claude',
      }
      const watcher = new SessionWatcher(
        db,
        watcherDeps({
          listClaude: async () => [listed],
          listCodex: null,
          housekeeper: () => null,
          readHistory: (p, ref) => sup.readHistory(p, ref),
          onChange: () => {},
          orbitHold: (id) => sup.orbitHold(id),
          releaseWhenIdle: (id) => sup.releaseWhenIdle(id),
          log: (line) => console.log(line),
        }),
      )
      await watcher.scan()
      return getRun(db, runId)!
    }
    try {
      const run = await sup.startRun(null, 'claude', { text: '/loop 1m say LOOP-TICK', images: [] }, { folder, model: HAIKU })
      runId = run.id
      expect((await settled(runId)).status).toBe('idle')
      const nativeRef = getRun(db, runId)!.nativeRef!
      const transcriptPath = (await findTranscript(claudeProjectsDir(), nativeRef))!
      expect(transcriptPath, 'the session has a transcript').toBeTruthy()
      const transcript = () =>
        readFileSync(transcriptPath, 'utf8')
          .split('\n')
          .filter(Boolean)
          .flatMap((l) => {
            try {
              return [JSON.parse(l)]
            } catch {
              return []
            }
          })
      const toolUses = (name: string) =>
        transcript().flatMap((r) =>
          r.type === 'assistant' && Array.isArray(r.message?.content) ? r.message.content.filter((c: any) => c.type === 'tool_use' && c.name === name) : [],
        )
      const loops = async () => ((await claude.readHistory(nativeRef))?.jobs ?? []).filter((j) => j.kind === 'loop')
      const scheduled = await loops()
      console.log('live loop: jobs before Stop:', JSON.stringify(scheduled))
      expect(toolUses('CronCreate')).toHaveLength(1)
      expect(scheduled.map((j) => j.id)).toHaveLength(1)

      const stopAt = Date.now()
      await sup.interrupt(runId)
      const stopped = getRun(db, runId)!
      console.log('live loop: after Stop:', JSON.stringify({ status: stopped.status, error: stopped.error, hold: claude.hold(runId) }))
      expect(stopped.error ?? null).toBeNull()
      // The transcript shows each loop job cancelled, and the record lists no loop left.
      const deletes = toolUses('CronDelete').map((t: any) => t.input?.id)
      console.log('live loop: CronDelete calls:', JSON.stringify(deletes))
      expect(deletes).toEqual(expect.arrayContaining(scheduled.map((j) => j.id)))
      expect(await loops()).toEqual([])
      expect(claude.hold(runId).live, 'Stop stopped the child').toBe(false)

      // The record, written by Orbit's own child up to its Stop, is not read as continued elsewhere.
      const scanned = await scanOwnRecord(nativeRef)
      console.log('live loop: after the scan:', JSON.stringify({ status: scanned.status, outside: scanned.outside }))
      expect(isObserved(scanned)).toBe(false)
      expect(scanned.outside).toMatchObject({ driven: true })

      // A resume does not bring the loop back: no scheduled turn within the loop's interval plus a margin.
      await sup.continueRun(runId, { text: 'Reply with exactly: AFTER-STOP', images: [] })
      expect((await settled(runId)).status).toBe('idle')
      const finals = listEventsForRun(db, runId).flatMap((e) => (e.type === 'message' && e.role === 'assistant' && e.final ? [e.text] : []))
      expect(finals.at(-1)).toContain('AFTER-STOP')
      const resumedAt = Date.now()
      const startsAfterResume = turnStarts.length
      const watchMs = MIN + 45_000
      for (let waited = 0; waited < watchMs; waited += 5_000) {
        expect(claude.hold(runId).live, 'the resumed child stays up through the window').toBe(true)
        await new Promise((r) => setTimeout(r, 5_000))
      }
      const wakeups = transcript().filter((r) => r.wakeupSource === 'schedule_wakeup' && Date.parse(r.timestamp) > stopAt)
      console.log(`live loop: watched ${watchMs / 1000}s after the resumed turn; turn starts since: ${turnStarts.length - startsAfterResume}; schedule wakeups since Stop: ${wakeups.length}`)
      expect(wakeups).toEqual([])
      expect(turnStarts.slice(startsAfterResume).filter((at) => at > resumedAt)).toEqual([])
      expect(await loops()).toEqual([])
      expect(isObserved(await scanOwnRecord(nativeRef))).toBe(false)
    } finally {
      if (runId) await claude.stop(runId)
      await claude.dispose()
      db.close()
    }
  })
  // Stop pressed while a send resumes the session (no live child yet): the restricted child alone cancels the loop, the
  // send is not delivered, never two claude processes hold the session, and no tick comes after.
  it('claude Stop while a send is resuming the session: one cancellation, one process at a time, no tick after (F1)', { timeout: 600_000 }, async () => {
    freshHome()
    const folder = temp('orbit-live-skills-race-')
    const db = openDb(dbPath())
    const claude = new ClaudeAdapter({ injectSkills: injectFor('claude'), idleTimeoutMs: 20 * MIN })
    const sup = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), dot: new FakeAdapter('dot') }, () => {})
    let runId = ''
    let nativeRef = ''
    // Every claude process on the session, sampled while the test runs: the most seen at once.
    let most = 0
    const sample = () => {
      if (!nativeRef) return
      const out = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).stdout
      const on = out.split('\n').filter((l) => l.includes(nativeRef) && l.includes(' -p ') && l.includes('--input-format'))
      most = Math.max(most, on.length)
    }
    const sampler = setInterval(sample, 50)
    const settled = async (id: string) => {
      await vi.waitFor(() => expect(isActive(getRun(db, id)!.status)).toBe(false), { timeout: 180_000, interval: 500 })
      return getRun(db, id)!
    }
    const scanOwnRecord = async () => {
      const history = await claude.readHistory(nativeRef)
      const listed: OutsideSession = {
        provider: 'claude',
        nativeRef,
        folder,
        title: null,
        firstMessage: '/loop 1m say LOOP-TICK',
        lastActivityAt: history?.lastActivityAt ? Date.parse(history.lastActivityAt) : Date.now(),
        startedIn: 'claude',
      }
      const watcher = new SessionWatcher(
        db,
        watcherDeps({
          listClaude: async () => [listed],
          listCodex: null,
          housekeeper: () => null,
          readHistory: (p, ref) => sup.readHistory(p, ref),
          onChange: () => {},
          orbitHold: (id) => sup.orbitHold(id),
          releaseWhenIdle: (id) => sup.releaseWhenIdle(id),
          log: (line) => console.log(line),
        }),
      )
      await watcher.scan()
      return getRun(db, runId)!
    }
    try {
      const run = await sup.startRun(null, 'claude', { text: '/loop 1m say LOOP-TICK', images: [] }, { folder, model: HAIKU })
      runId = run.id
      expect((await settled(runId)).status).toBe('idle')
      nativeRef = getRun(db, runId)!.nativeRef!
      const transcriptPath = (await findTranscript(claudeProjectsDir(), nativeRef))!
      const transcript = () =>
        readFileSync(transcriptPath, 'utf8')
          .split('\n')
          .filter(Boolean)
          .flatMap((l) => {
            try {
              return [JSON.parse(l)]
            } catch {
              return []
            }
          })
      const toolUses = (name: string) =>
        transcript().flatMap((r) =>
          r.type === 'assistant' && Array.isArray(r.message?.content) ? r.message.content.filter((c: any) => c.type === 'tool_use' && c.name === name) : [],
        )
      const loops = async () => ((await claude.readHistory(nativeRef))?.jobs ?? []).filter((j) => j.kind === 'loop')
      const scheduled = await loops()
      expect(scheduled).toHaveLength(1)
      // The run's loop is on record (read while its child holds it), then its child is let go: the next send resumes.
      expect(isObserved(await scanOwnRecord())).toBe(false)
      await claude.stop(runId)
      await vi.waitFor(() => expect(claude.hold(runId).live).toBe(false), { timeout: 10_000 })
      // Stop is pressed the moment the send's resume begins.
      const resume = claude.resume.bind(claude)
      let stopping: Promise<void> | null = null
      claude.resume = (cfg) => {
        const resuming = resume(cfg)
        stopping ??= sup.interrupt(runId)
        return resuming
      }
      const stopAt = Date.now()
      const sent = await sup.continueRun(runId, { text: 'Reply with exactly: RACED', images: [] }).then(
        () => 'sent',
        (err: unknown) => `refused: ${err instanceof Error ? err.message : String(err)}`,
      )
      expect(stopping, 'Stop began while the send resumed the session').not.toBeNull()
      await stopping
      claude.resume = resume
      const stopped = getRun(db, runId)!
      const deletes = toolUses('CronDelete').map((t: any) => t.input?.id)
      const uncertain = listEventsForRun(db, runId).filter((e) => e.type === 'delivery.uncertain').map((e) => (e as { text: string }).text)
      console.log('live race:', JSON.stringify({ sent, status: stopped.status, error: stopped.error, stopUnfinished: stopped.stopUnfinished ?? false, deletes, uncertain, most, hold: claude.hold(runId) }))
      expect(sent).toMatch(/^refused/)
      expect(uncertain).toEqual(['Reply with exactly: RACED'])
      expect(stopped.error ?? null).toBeNull()
      expect(deletes).toEqual(scheduled.map((j) => j.id))
      expect(await loops()).toEqual([])
      expect(most, 'never two claude processes on the session at once').toBe(1)
      expect(claude.hold(runId).live).toBe(false)
      expect(isObserved(await scanOwnRecord())).toBe(false)
      // No tick after: none in the loop's interval plus a margin, and nothing more cancelled.
      const watchMs = MIN + 30_000
      await new Promise((r) => setTimeout(r, watchMs))
      const wakeups = transcript().filter((r) => r.wakeupSource === 'schedule_wakeup' && Date.parse(r.timestamp) > stopAt)
      const ticks = transcript().filter((r) => r.type === 'user' && Date.parse(r.timestamp) > stopAt && JSON.stringify(r.message ?? '').includes('LOOP-TICK'))
      console.log(`live race: watched ${watchMs / 1000}s after Stop; wakeups: ${wakeups.length}; tick prompts: ${ticks.length}; CronDelete calls: ${toolUses('CronDelete').length}; most processes at once: ${most}`)
      expect(wakeups).toEqual([])
      expect(ticks).toEqual([])
      expect(toolUses('CronDelete')).toHaveLength(1)
      expect(most).toBe(1)
    } finally {
      clearInterval(sampler)
      if (runId) await claude.stop(runId)
      await claude.dispose()
      db.close()
    }
  })

  // Stop cancels the loop in a child that resumes the session restricted to the two cancelling tools: a session rule
  // granted earlier (Bash, accepted for the session) has no tool to apply to there.
  it('claude Stop: the restricted child has only the cancelling tools, whatever the session was granted (R1)', { timeout: 600_000 }, async () => {
    freshHome()
    const folder = temp('orbit-live-skills-stopchild-')
    const inits: { args: string[]; init: any }[] = []
    const claude = new ClaudeAdapter({
      injectSkills: injectFor('claude'),
      idleTimeoutMs: 20 * MIN,
      // Default permission mode for the run, so Bash asks and Orbit grants it for the session.
      env: { ...process.env, ORBIT_FORCE_PROMPTS: '1' },
      // Plain children (no keeper), each one's system/init recorded beside its command line.
      spawn: (bin, args, cwd) => {
        const child = start(bin, args, { cwd, env: claudeChildEnv() }).child
        const seen = { args, init: null as any }
        inits.push(seen)
        child.stdout.on(
          'data',
          lineSplitter((line) => {
            try {
              const m = JSON.parse(line)
              if (m.type === 'system' && m.subtype === 'init' && !seen.init) seen.init = m
            } catch {
              // not a line of JSON
            }
          }),
        )
        return child
      },
    })
    const runId = 'live-stop-child'
    const events: NormalizedEvent[] = []
    const asked: string[] = []
    let granted = false
    claude.onEvent((id, e) => {
      if (id !== runId) return
      events.push(e)
      if (e.type !== 'request.opened') return
      const prompt = e.prompt as { tool_name?: string; input?: Record<string, unknown> }
      const tool = String(prompt.tool_name)
      asked.push(`${tool} ${JSON.stringify(prompt.input).slice(0, 200)}`)
      // Bash for the session (exactly the command asked for, or it then listing that file, as haiku does); the loop's own
      // scheduling once; anything else declined.
      const file = join(folder, 'granted-r1.txt')
      const grants = tool === 'Bash' && [`touch ${file}`, `touch ${file} && ls -l ${file}`].includes(String(prompt.input?.['command']))
      if (grants) granted = true
      const decision = grants ? 'acceptForSession' : loopToolAllowed(tool, prompt.input) ? 'accept' : 'decline'
      void claude.answer(id, e.providerRequestId, { kind: 'approval', decision }).catch((err) => console.log(`live stop child: answer failed: ${err}`))
    })
    const completed = () => events.filter((e) => e.type === 'turn.completed').length
    try {
      const { nativeRef } = await claude.start(
        { runId, folder, model: HAIKU, permissionProfile: 'auto', endsWithOrbit: true },
        // A command that writes, so default mode asks (a read-only one like echo runs without asking).
        { text: `Run this exact Bash command: touch ${join(folder, 'granted-r1.txt')}`, images: [] },
      )
      await waitFor(() => completed() >= 1 || events.some((e) => e.type === 'run.failed'), 180_000)
      console.log('live stop child: first turn:', JSON.stringify({ asked, failed: events.filter((e) => e.type === 'run.failed') }))
      expect(granted, 'Bash asked and was granted for the session').toBe(true)
      await claude.send(runId, { text: '/loop 1m say LOOP-TICK', images: [] })
      await waitFor(() => completed() >= 2 || events.some((e) => e.type === 'run.failed'), 180_000)
      const loops = async () => ((await claude.readHistory(nativeRef))?.jobs ?? []).filter((j) => j.kind === 'loop')
      expect((await loops()).length).toBe(1)

      expect(await claude.interrupt(runId)).toEqual({ unfinished: false })
      const stopper = inits.find((s) => s.args.includes('--setting-sources'))
      console.log('live stop child: args:', JSON.stringify(stopper?.args))
      console.log('live stop child: init:', JSON.stringify({ tools: stopper?.init?.tools, mcp_servers: stopper?.init?.mcp_servers, permissionMode: stopper?.init?.permissionMode }))
      console.log('live stop child: requests the run saw:', JSON.stringify(asked))
      expect(stopper?.init?.tools).toEqual(['CronDelete', 'ScheduleWakeup'])
      expect(stopper?.init?.mcp_servers).toEqual([])
      expect(stopper?.init?.permissionMode).toBe('default')
      expect(await loops()).toEqual([])
      expect(claude.hold(runId).live).toBe(false)
    } finally {
      await claude.stop(runId)
      await claude.dispose()
    }
  })
})
