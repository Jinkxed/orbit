/**
 * Acceptance driver for the Tasks plan's `for-you` step: one batch of fixture turn endings through the Tasks runner on
 * Claude Haiku and on Codex Terra (no app launched). Results land in <ORBIT_HOME>/acceptance.json.
 *
 * Plans 1 to 5's steps and the detached runs plan's step 17 drove goals (a goal tab, its composer, its run log) and
 * went with them (TOOL-328, 2026-12-08); they could not run since the + New Goal menu went (TOOL-60).
 *
 *   pnpm acceptance                 every step, fresh ORBIT_HOME
 *   pnpm acceptance for-you         the Tasks session on both providers
 *
 * It never touches Orbit's real data root, and the step archives every Codex thread it creates.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, type Readable } from 'node:stream'
// Explicit .ts extensions: this script runs under Node's type stripping, which resolves no others.
import { resolveGeminiBin } from '../src/main/providers/gemini/binary.ts'
import { readLines } from '../src/main/lines.ts'
// The Tasks step's main-process modules are imported inside it (forYouModules).
import type { ClaudeAdapter } from '../src/main/providers/claude/adapter.ts'
import type { CodexAdapter } from '../src/main/providers/codex/adapter.ts'
import type { GeminiAdapter } from '../src/main/providers/gemini/adapter.ts'
import type { ChildLike } from '../src/main/providers/common.ts'
import type { ForYouProvider } from '../src/shared/foryou.ts'
import { seedPreferredAgent } from './acceptance-home.ts'

const HOME = realpathSync(process.env['ORBIT_ACCEPT_HOME'] ?? mkdtempSync(join(tmpdir(), 'orbit-accept-')))
// Orbit's own readers (keeper folders, the Codex server and watcher records) find its files through ORBIT_HOME.
process.env['ORBIT_HOME'] = HOME
const RESULTS = join(HOME, 'acceptance.json')
type Status = 'PASS' | 'FAIL' | 'NOT POSSIBLE'
interface StepResult {
  step: string
  status: Status
  evidence: string[]
}

const results: StepResult[] = existsSync(RESULTS) ? (JSON.parse(readFileSync(RESULTS, 'utf8')) as StepResult[]) : []
const saveResults = () => writeFileSync(RESULTS, JSON.stringify(results, null, 2))


// ---------- steps ----------

function record(step: string, status: Status, evidence: string[]): void {
  const i = results.findIndex((r) => r.step === step)
  const entry = { step, status, evidence }
  if (i >= 0) results[i] = entry
  else results.push(entry)
  saveResults()
  console.log(`\n[accept] Step ${step}: ${status}\n  ${evidence.join('\n  ')}\n`)
}

/** The archive log lines, also written to <ORBIT_HOME>/archive.log for the acceptance doc. */
const archiveLog: string[] = []
const archived = (line: string) => {
  console.log(line)
  archiveLog.push(line)
  writeFileSync(join(HOME, 'archive.log'), `${archiveLog.join('\n')}\n`)
}

// ---------- Tasks plan: the Tasks session, live on both providers ----------

/** A turn ending that clearly leaves a follow-up for Chad (a separate PR). */
const FY_FOLLOW_UP =
  'Fixed the flaky upload test and merged PR 412. Next: open a separate PR for the retry logic in the uploader; I kept it out of this change so the diff stays small.'
/** A turn ending that leaves nothing to come back to. */
const FY_DONE = 'Renamed the config loader variables for readability. All tests pass and nothing is left to do.'

/** Every JSON line a stream carries, appended to `into` as it arrives (non-JSON lines are skipped). */
function jsonTap(stream: Readable, into: Record<string, unknown>[]): void {
  readLines(stream, (line) => {
    try {
      into.push(JSON.parse(line) as Record<string, unknown>)
    } catch {
      // not a JSON line
    }
  })
}

/** What the Tasks step saw on the wire: Claude's argv and stdout, Codex's requests (stdin) and replies (stdout). */
interface ForYouWire {
  claudeArgs: string[][]
  claudeOut: Record<string, unknown>[]
  codexSent: Record<string, unknown>[]
  codexReceived: Record<string, unknown>[]
  geminiSpawns: { args: string[]; cwd: string | undefined }[]
  geminiSent: Record<string, unknown>[]
  geminiReceived: Record<string, unknown>[]
}

/** The main-process modules the Tasks step drives, loaded when it runs. */
async function forYouModules() {
  const [foryou, ops, runner, claude, codex, gemini, agentDef, geminiHousekeeping, lockdown, db, settings] = await Promise.all([
    import('../src/shared/foryou.ts'),
    import('../src/main/foryou/ops.ts'),
    import('../src/main/foryou/runner.ts'),
    import('../src/main/providers/claude/adapter.ts'),
    import('../src/main/providers/codex/adapter.ts'),
    import('../src/main/providers/gemini/adapter.ts'),
    import('../src/main/providers/gemini/agentDef.ts'),
    import('../src/main/housekeeping/gemini.ts'),
    import('../src/main/providers/codex/lockdown.ts'),
    import('../src/main/store/db.ts'),
    import('../src/main/store/settings.ts'),
  ])
  return {
    FOR_YOU_DEFAULTS: foryou.FOR_YOU_DEFAULTS,
    FOR_YOU_MODE_KEY: foryou.FOR_YOU_MODE_KEY,
    FOR_YOU_MODEL_KEY: foryou.FOR_YOU_MODEL_KEY,
    FOR_YOU_PROVIDER_KEY: foryou.FOR_YOU_PROVIDER_KEY,
    parseReply: ops.parseReply,
    ForYouRunner: runner.ForYouRunner,
    ClaudeAdapter: claude.ClaudeAdapter,
    CodexAdapter: codex.CodexAdapter,
    GeminiAdapter: gemini.GeminiAdapter,
    TOOLLESS_AGENT: agentDef.TOOLLESS_AGENT,
    agentPath: agentDef.agentPath,
    forgetConversation: geminiHousekeeping.forgetConversation,
    DISABLED_FEATURES: lockdown.DISABLED_FEATURES,
    openDb: db.openDb,
    setSetting: settings.setSetting,
  }
}
type ForYouModules = Awaited<ReturnType<typeof forYouModules>>

/** The real CLIs, spawned as the adapters would, with their traffic copied into `wire`. */
function tappedAdapters(mod: ForYouModules, wire: ForYouWire): { claude: ClaudeAdapter; codex: CodexAdapter; gemini: GeminiAdapter } {
  // Tasks runs are tool-less, so they never inject skills: a call would be a bug, said rather than served.
  const injectSkills = async (folder: string): Promise<never> => {
    throw new Error(`the Tasks step injects no skills (asked for ${folder})`)
  }
  const claude = new mod.ClaudeAdapter({
    injectSkills,
    spawn: (bin, args, cwd) => {
      wire.claudeArgs.push(args)
      const child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
      jsonTap(child.stdout, wire.claudeOut)
      return child
    },
  })
  const codex = new mod.CodexAdapter({ injectSkills, spawn: (bin, args) => tappedChild(bin, args, undefined, wire.codexSent, wire.codexReceived) })
  const gemini = new mod.GeminiAdapter({
    injectSkills,
    spawn: (bin, args, cwd) => {
      wire.geminiSpawns.push({ args, cwd })
      return tappedChild(bin, args, cwd, wire.geminiSent, wire.geminiReceived)
    },
  })
  return { claude, codex, gemini }
}

/** A JSON-RPC child with every line it is sent copied into `sent` and every line it writes into `received`. */
function tappedChild(bin: string, args: string[], cwd: string | undefined, sent: Record<string, unknown>[], received: Record<string, unknown>[]): ChildLike {
  const real = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
  // The adapter writes to a pass-through that feeds the real stdin, so every request is seen as sent.
  const stdin = new PassThrough()
  stdin.pipe(real.stdin)
  real.stdin.on('error', () => {})
  jsonTap(stdin, sent)
  jsonTap(real.stdout, received)
  const child = {
    stdin,
    stdout: real.stdout,
    stderr: real.stderr,
    kill: (signal?: NodeJS.Signals) => real.kill(signal),
    on: (event: string, cb: (...a: unknown[]) => void) => {
      real.on(event, cb)
      return child
    },
  }
  return child as unknown as ChildLike
}

/**
 * One batch of the two fixture turn endings on one provider, through ForYouRunner and the real adapter, in its own
 * ORBIT_HOME under `root`. Returns whether every check passed; the evidence lines go to `ev`.
 */
async function forYouBatch(mod: ForYouModules, provider: ForYouProvider, model: string, root: string, ev: string[]): Promise<boolean> {
  const home = join(root, provider)
  process.env['ORBIT_HOME'] = home
  const d = mod.openDb(join(home, 'orbit.db'))
  mod.setSetting(d, mod.FOR_YOU_MODE_KEY, 'edits')
  mod.setSetting(d, mod.FOR_YOU_PROVIDER_KEY, provider)
  mod.setSetting(d, mod.FOR_YOU_MODEL_KEY, model)
  const fixtures = [
    { id: randomUUID(), ref: randomUUID(), title: 'Uploader fixes', text: FY_FOLLOW_UP },
    { id: randomUUID(), ref: randomUUID(), title: 'Config cleanup', text: FY_DONE },
  ]
  const queuedAt = Date.now()
  const insert = d.prepare(
    'INSERT INTO todo_inputs (id, provider, native_ref, turn_key, session_title, folder, final_text, queued_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
  fixtures.forEach((f, i) => insert.run(f.id, provider, f.ref, `fixture-${i}`, f.title, '~/code/uploader', f.text, queuedAt + i))
  const [follow, done] = fixtures as [(typeof fixtures)[0], (typeof fixtures)[0]]
  ev.push(`[${provider}] queued turn endings: first ${follow.id} (leaves a follow-up), second ${done.id} (leaves none)`)

  const wire: ForYouWire = { claudeArgs: [], claudeOut: [], codexSent: [], codexReceived: [], geminiSpawns: [], geminiSent: [], geminiReceived: [] }
  const adapters = tappedAdapters(mod, wire)
  const finals: string[] = []
  const offFinal = adapters[provider].onEvent((runId, e) => {
    if (runId.startsWith('for-you:') && e.type === 'message' && e.role === 'assistant' && e.final) finals.push(e.text)
  })
  const logs: string[] = []
  const runner = new mod.ForYouRunner(d, { adapters, agents: () => null, onChange: () => {}, log: (m) => logs.push(m) })
  runner.start()
  const checks: Record<string, boolean> = {}
  try {
    const t0 = Date.now()
    // The batch the poll would send once due, sent now: exactly one exchange, no retries.
    const applied = await runner.flushNow()
    ev.push(`[${provider}] batch on ${model}: applied=${applied} in ${Math.round((Date.now() - t0) / 1000)} s; runner log: ${JSON.stringify(logs)}`)
    const raw = finals.at(-1) ?? null
    ev.push(`[${provider}] raw reply: ${JSON.stringify(raw)}`)
    const parsed = raw === null ? null : mod.parseReply(raw)
    ev.push(`[${provider}] parsed ops: ${JSON.stringify(parsed?.ops ?? null)}; reply line: ${JSON.stringify(parsed?.reply ?? null)}`)
    const consumed = (d.prepare('SELECT COUNT(*) AS n FROM todo_inputs WHERE consumed_at IS NOT NULL').get() as { n: number }).n
    const todos = d.prepare('SELECT text, origin, source_provider, source_ref, source_turn, created_by FROM todos').all() as Record<string, string>[]
    ev.push(`[${provider}] todos after the batch: ${JSON.stringify(todos)}; turn endings consumed: ${consumed}`)
    checks['reply parses and validates'] = applied && parsed !== null && consumed === 2 && !logs.some((l) => l.includes('dropped'))
    const cites = (parsed?.ops ?? []).some((op) => (op as { op?: unknown; from?: unknown }).op === 'add' && (op as { from?: unknown }).from === follow.id)
    checks['an add cites the first input'] = cites && todos.some((t) => t['source_ref'] === follow.ref && t['created_by'] === 'for_you')

    if (provider === 'claude') {
      const args = wire.claudeArgs[0] ?? []
      const at = args.indexOf('--tools')
      ev.push(`[claude] spawns: ${wire.claudeArgs.length}; argv: ${JSON.stringify(args)}`)
      const init = wire.claudeOut.find((m) => m['type'] === 'system' && m['subtype'] === 'init')
      ev.push(`[claude] init event: model=${JSON.stringify(init?.['model'])} tools=${JSON.stringify(init?.['tools'])} mcp_servers=${JSON.stringify(init?.['mcp_servers'])}`)
      checks['started with no tools (args)'] =
        at >= 0 && args[at + 1] === '' && ['--safe-mode', '--strict-mcp-config'].every((a) => args.includes(a)) && args[args.indexOf('--permission-mode') + 1] === 'manual'
      checks['init lists no tools and no MCP servers'] =
        Array.isArray(init?.['tools']) && (init['tools'] as unknown[]).length === 0 && Array.isArray(init['mcp_servers']) && (init['mcp_servers'] as unknown[]).length === 0
      ev.push(`[claude] model calls: ${wire.claudeOut.filter((m) => m['type'] === 'result').length} turn result(s)`)
    } else if (provider === 'gemini') {
      const spawned = wire.geminiSpawns[0]
      const agentFile = spawned?.cwd ? mod.agentPath(spawned.cwd, mod.TOOLLESS_AGENT) : null
      const agent = agentFile && existsSync(agentFile) ? readFileSync(agentFile, 'utf8') : ''
      const opened = wire.geminiSent.find((m) => m['method'] === 'session/new')
      ev.push(`[gemini] spawns: ${JSON.stringify(wire.geminiSpawns)}; session/new params: ${JSON.stringify(opened?.['params'] ?? null)}`)
      checks['started as the tool-less agent, no MCP servers'] =
        wire.geminiSpawns.length === 1 &&
        JSON.stringify(spawned?.args.slice(-2)) === JSON.stringify(['--agent', mod.TOOLLESS_AGENT]) &&
        ['tools: []', 'excludeDefaultComponents: true', 'inheritMcp: false'].every((line) => agent.split('\n').includes(line)) &&
        JSON.stringify((opened?.['params'] as { mcpServers?: unknown } | undefined)?.mcpServers) === '[]'
      const updates = wire.geminiReceived.filter((m) => m['method'] === 'session/update').map((m) => ((m['params'] as { update?: { sessionUpdate?: string } }).update?.sessionUpdate ?? ''))
      const asked = wire.geminiReceived.filter((m) => m['method'] === 'session/request_permission').length
      ev.push(`[gemini] tool calls: ${updates.filter((u) => u === 'tool_call').length}; permission requests: ${asked}; model calls: ${wire.geminiSent.filter((m) => m['method'] === 'session/prompt').length} session/prompt request(s)`)
      checks['the turn called no tool'] = updates.length > 0 && !updates.includes('tool_call') && asked === 0
    } else {
      const start = wire.codexSent.find((m) => m['method'] === 'thread/start')
      const params = (start?.['params'] ?? {}) as { sandbox?: unknown; approvalPolicy?: unknown; ephemeral?: unknown; config?: Record<string, unknown> }
      ev.push(`[codex] thread/start params: ${JSON.stringify(params)}`)
      const features = (params.config?.['features'] ?? {}) as Record<string, unknown>
      const servers = Object.values((params.config?.['mcp_servers'] ?? {}) as Record<string, { enabled?: unknown }>)
      checks['started with no tools (read-only, never approve, lockdown)'] =
        params.sandbox === 'read-only' &&
        params.approvalPolicy === 'never' &&
        params.ephemeral === false &&
        params.config?.['web_search'] === 'disabled' &&
        JSON.stringify(params.config?.['notify']) === '[]' &&
        mod.DISABLED_FEATURES.every((f) => features[f] === false) &&
        servers.every((s) => s.enabled === false)
      ev.push(`[codex] model calls: ${wire.codexSent.filter((m) => m['method'] === 'turn/start').length} turn/start request(s)`)
    }
  } finally {
    // A thread/list or archive that throws still leaves the runner and adapters disposed and the database closed.
    try {
      if (provider === 'codex') {
        // Retire (and so archive) every session this batch recorded, then confirm each thread it created is archived.
        const unretired = () => (d.prepare('SELECT COUNT(*) AS n FROM for_you_session WHERE retired_at IS NULL').get() as { n: number }).n
        for (let left = unretired(); left > 0; left--) await runner.retireCurrent()
        const startIds = new Set(wire.codexSent.filter((m) => m['method'] === 'thread/start').map((m) => m['id']))
        const threads = wire.codexReceived
          .filter((m) => startIds.has(m['id']))
          .map((m) => ((m['result'] as { thread?: { id?: string } } | undefined)?.thread?.id ?? null))
          .filter((id): id is string => id !== null)
        let allArchived = threads.length > 0
        for (const threadId of threads) {
          const req = wire.codexSent.find((m) => m['method'] === 'thread/archive' && (m['params'] as { threadId?: string })?.threadId === threadId)
          const res = req ? wire.codexReceived.find((m) => m['id'] === req['id']) : undefined
          if (!req) await adapters.codex.archive(threadId)
          const listed = await adapters.codex.call<{ data: { id: string }[] }>('thread/list', { archived: true, includedThreadIds: [threadId] })
          const isArchived = listed.data.some((t) => t.id === threadId)
          archived(`[accept] archived codex thread ${threadId} (Tasks session; archive response ${JSON.stringify(res ?? 'sent by the step')}; thread/list archived:true lists it: ${isArchived})`)
          ev.push(`[codex] thread ${threadId}: thread/archive ${res && !('error' in res) ? 'answered ok' : JSON.stringify(res ?? null)}; listed as archived: ${isArchived}`)
          allArchived &&= isArchived
        }
        checks['Codex thread archived'] = allArchived && unretired() === 0
      }
    } finally {
      offFinal()
      runner.dispose()
      adapters.claude.dispose()
      adapters.codex.dispose()
      adapters.gemini.dispose()
      d.close()
      if (provider === 'gemini') {
        // agy saves every session as a conversation in Chad's agy store: the ones this batch made are deleted.
        const made = wire.geminiReceived.flatMap((m) => ((m['result'] as { sessionId?: unknown } | undefined)?.sessionId ?? [])) as string[]
        if (made.length) {
          const bin = await resolveGeminiBin()
          for (const id of made) await mod.forgetConversation(bin, id)
        }
        ev.push(`[gemini] deleted agy conversations: ${JSON.stringify(made)}`)
      }
    }
  }
  for (const [name, ok] of Object.entries(checks)) ev.push(`[${provider}] ${ok ? 'PASS' : 'FAIL'}: ${name}`)
  return Object.values(checks).every(Boolean) && Object.keys(checks).length === 4
}

/**
 * Tasks plan Task 12: one batch of two fixture turn endings on Claude Haiku, one on Codex Terra and one on Gemini
 * Hydrogen, through the Tasks runner and the real adapters, in a temp ORBIT_HOME deleted afterwards. Checks the reply
 * parses and validates, an add cites the turn ending that leaves a follow-up, the session started with no tools (and
 * on Gemini called none), and the Codex thread is archived; the Gemini conversations are deleted from agy's store.
 */
async function stepForYou(): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-foryou-')))
  const saved = { home: process.env['ORBIT_HOME'], watch: process.env['ORBIT_OUTSIDE_WATCH'] }
  process.env['ORBIT_OUTSIDE_WATCH'] = '0'
  const ev: string[] = [`ORBIT_HOME root ${root}`]
  let pass = true
  try {
    const mod = await forYouModules()
    for (const provider of ['claude', 'codex', 'gemini'] as const) {
      try {
        pass = (await forYouBatch(mod, provider, mod.FOR_YOU_DEFAULTS[provider].model, root, ev)) && pass
      } catch (err) {
        pass = false
        ev.push(`[${provider}] threw: ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
      }
    }
  } finally {
    for (const [key, value] of [['ORBIT_HOME', saved.home], ['ORBIT_OUTSIDE_WATCH', saved.watch]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
    ev.push(`Removed ${root}: ${!existsSync(root)}`)
  }
  record('for-you', pass ? 'PASS' : 'FAIL', ev)
}

const STEPS: Record<string, () => Promise<void>> = {
  'for-you': stepForYou,
}

async function main(): Promise<void> {
  console.log(`[accept] ORBIT_HOME=${HOME}`)
  seedPreferredAgent(HOME)
  const wanted = process.argv.slice(2).filter((a) => a in STEPS)
  const steps = wanted.length ? wanted : Object.keys(STEPS)
  for (const s of steps) {
    try {
      await STEPS[s]!()
    } catch (err) {
      record(s, 'FAIL', [`Step threw: ${err instanceof Error ? err.stack ?? err.message : String(err)}`])
    }
  }
  console.log(`[accept] results: ${RESULTS}`)
  for (const r of results) console.log(`Step ${r.step}: ${r.status}`)
}

await main()
