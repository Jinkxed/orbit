import { trackerWrite, type TrackerWrite } from '../../tickets/trackerWrite'
import type { OutgoingMessage } from '../types'
import { spawn as spawnChild } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isFile, withFileLines, type UserMessage } from '../../../shared/attachments'
import { geminiEffort, geminiModelId } from '../../../shared/models'
import type { ReportedCommand } from '../../../shared/commands'
import { GEMINI_PERMISSION_METHOD, geminiOption } from '../../../shared/pendingPrompt'
import { acpEditPath } from '../../../shared/toolTarget'
import { loadAttachments } from '../../attachments'
import { unlessAborted, withDeadline } from '../../timeout'
import { assertCommandsOnPath, collectStderr, EventHub, reportedCommands, retryingLookup, STDERR_TAIL, withStderr } from '../common'
import type { ChildLike } from '../common'
import { JsonRpcClient, JsonRpcError } from '../jsonrpc'
import type { RequestId } from '../jsonrpc'
import { assertNotStopped, MessageNotDispatchedError, RequestChangedError, RequestGoneError, skillsFolder } from '../types'
import { SESSION_TOOLS_SERVER, sessionToolsFor } from '../../sessionTools/launch'
import { INSTRUCTIONS, LOCAL_TOOL_NAMES } from '../../sessionTools/mcp'
import type { InjectSkills, NormalizedEvent, ProviderAdapter, ProviderHistory, RequestAnswer, RunConfig, TerminalLaunch } from '../types'
import { sameFolders } from '../../../shared/extraFolders'
import { TERMINAL_STILL_ENDING } from '../../../shared/terminal'
import { headingHeadline, THOUGHT_HEADING, thoughtHeadline } from '../../../shared/text'
import { autoAllowsEdit } from './autoAllow'
import { assertGeminiBin, resolveGeminiBin } from './binary'
import { AGENT_CHECK_MS, defaultToollessHome, TOOLLESS_AGENT, toollessAgentMarkdown, ToollessGuard, writeAgent } from './agentDef'
import { readGeminiHistory } from './transcript'

export interface GeminiAdapterOptions {
  sessionToolsInstructions?(): string
  trackerRefused?(sessionId: string, operation: TrackerWrite): void
  /** Defaults to ORBIT_GEMINI_BIN, then the first `agy` on Orbit's PATH. */
  binPath?: string
  env?: NodeJS.ProcessEnv
  /** `cwd` is set for the tool-less child only (its agent home); the other child runs where Orbit does. */
  spawn?: (bin: string, args: string[], cwd?: string) => ChildLike
  /** How long the handshake, session and config calls may go unanswered. A prompt is never timed: it lasts the turn. */
  callTimeoutMs?: number
  /** How long a message waits on a stopped turn's prompts to resolve before it is refused. */
  drainTimeoutMs?: number
  /** The session record reader; defaults to agy's transcript under ~/.gemini/antigravity-cli. */
  readHistory?: (nativeRef: string) => Promise<ProviderHistory | null>
  /** Tags this adapter's provider request ids; defaults to a random token, so ids never repeat across Orbit launches. */
  instanceId?: string
  /** The folder the tool-less child runs in, holding its agent definition; defaults to defaultToollessHome(). */
  toollessHome?: string
  /** How long a new tool-less session may go without reporting its commands; defaults to AGENT_CHECK_MS. */
  agentCheckMs?: number
  /** Brings a folder's injection folder up to date; required, so none skips the built-ins (skillInjector). */
  injectSkills: InjectSkills
}

/** `agy acp` speaks the Agent Client Protocol on stdio; telemetry stays off (Orbit's privacy floor). */
export const AGY_ACP_ARGS = ['acp', '--disable-telemetry']
/** The tool-less child: the same server, running every session as Orbit's tool-less agent. */
const AGY_ACP_TOOLLESS_ARGS = [...AGY_ACP_ARGS, '--agent', TOOLLESS_AGENT]
export const NOT_SIGNED_IN = 'Sign in to the Antigravity CLI: run `agy` in a terminal'

/** What Orbit tells agy about itself: no file system and no terminal of its own (agy uses its own tools). */
export const GEMINI_INITIALIZE = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: 'orbit', title: 'Orbit', version: '0.1.0' },
}

const CALL_TIMEOUT_MS = 30_000
/** How long a new turn waits on a cancelled turn's prompts to resolve (agy resolves them within milliseconds). */
const DRAIN_MS = 5_000
/** How long a stopped turn holds its session at most, should agy never resolve its prompts. */
const DRAIN_CAP_MS = 60_000
const AUTH_REQUIRED_RE = /authentication required/i
/** agy's sign-in refusal. */
export const notSignedIn = (err: unknown): boolean => err instanceof JsonRpcError && AUTH_REQUIRED_RE.test(err.message)

/** One ACP select option as agy lists it in session/new, session/resume and set_config_option results. */
export interface ConfigOption {
  id: string
  type?: string
  currentValue?: unknown
  options?: { value: string; name?: string }[]
}

/** The tool call a permission request asks about, as far as Orbit reads it. */
interface PermissionToolCall {
  kind?: unknown
  name?: unknown
}

/** agy's names for the Orbit server's tools, the ones eligible for Orbit’s Auto allowlist: `mcp_<server>_<tool>` (seen live). */
const AUTO_ORBIT_TOOLS = new Set(LOCAL_TOOL_NAMES.map((tool) => `mcp_${SESSION_TOOLS_SERVER}_${tool}`))

const isAutoOrbitTool = (name: unknown): boolean => typeof name === 'string' && AUTO_ORBIT_TOOLS.has(name)

interface PermissionOption {
  name?: string
  optionId: string
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'
}

export interface SessionUpdate {
  sessionUpdate: string
  content?: { type?: string; text?: string }
  name?: string
  kind?: string
  title?: string
  locations?: { path?: string }[]
  availableCommands?: { name?: unknown; description?: unknown }[]
}

/** ACP content blocks Orbit sends in a prompt. */
type PromptBlock = { type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string }

/**
 * How much of a thought line is held: a first line read this far is taken as whole (its headline, thoughtHeadline, is
 * cut well before it), and a later line this long, which no heading is, is dropped to its end (Turn.skipLine).
 */
const THOUGHT_LINE_READ = 1024

/**
 * What a streamed thought is about now, and how far it is read: the newest bold heading whose line ended, when it has
 * one (a later section supersedes an earlier one, as Codex's newest summary section does), up to that heading's end;
 * else, while it has said nothing, the headline of its ended lines (thoughtHeadline: the first that says something, a
 * code fence saying nothing), up to their end, or of its one line once that is THOUGHT_LINE_READ long. Null while
 * neither is whole yet.
 */
function streamedHeadline(thought: string, said: boolean): { text: string | null; read: number } | null {
  // A heading is whole once its line ends; until then the line may go on, as a bold label's does.
  const heading = [...thought.matchAll(THOUGHT_HEADING)].findLast((m) => m.index + m[0].length < thought.length)
  if (heading) return { text: headingHeadline(heading), read: heading.index + heading[0].length }
  if (said) return null
  const end = thought.lastIndexOf('\n')
  const text = end < 0 ? null : thoughtHeadline(thought.slice(0, end))
  if (text) return { text, read: end }
  return thought.slice(end + 1).trimStart().length >= THOUGHT_LINE_READ ? { text: thoughtHeadline(thought), read: thought.length } : null
}

/**
 * One Orbit turn: from the prompt that found the session idle until the last prompt sent into it resolves. agy treats a
 * prompt sent mid-turn as steering: the earlier prompt resolves end_turn at once and the turn goes on under the new one.
 */
interface Turn {
  id: string
  /** Prompts sent in this turn whose session/prompt has not resolved. */
  prompts: number
  /** Release queued delivery bookkeeping on Stop even when the provider never answers. */
  cancelDelivery?: () => void
  /** Resolves once every prompt sent in this turn has resolved or failed. */
  settled: Promise<void>
  settle: () => void
  /** Interrupted, stopped or failed: its late updates and resolutions are dropped. */
  over: boolean
  /** Agent message text since the last flush. */
  text: string
  /**
   * The step's thought text not yet read for a headline (addThought): what came after the last headline it gave. The
   * step moving on (a tool call, message text, a flush) resets it.
   */
  thought: string
  /** The headline this step's thought last emitted; null while it has emitted none. Reset with `thought`. */
  thoughtSaid: string | null
  /**
   * The thought's line being written is dropped up to its end: it was read whole as a first line, or ran too long to
   * be a heading, and a bold run later in it opens no section. Reset with `thought`.
   */
  skipLine: boolean
}

interface Session {
  runId: string
  sessionId: string
  conn: Connection
  cfg: RunConfig
  /** The config options agy listed when the session was opened or resumed: what setEffort and setModel may set. */
  options: ConfigOption[] | undefined
  turn: Turn | null
  /** The message being prepared or sent; the next one waits on it, so messages reach agy in the order sent. */
  sending: Promise<void>
  /**
   * A cancelled or failed turn whose prompts agy has not resolved yet. ACP updates name the session, not the turn, so
   * the next turn waits on this: the old turn's late text and requests are dropped instead of landing in the new one.
   */
  draining: Promise<void> | null
}

interface OpenRequest {
  runId: string
  conn: Connection
  rpcId: RequestId
  turn: Turn
  generation: string
  request: { method: string; params: unknown }
  once: ReturnType<typeof geminiOption>
  always: ReturnType<typeof geminiOption>
  deny: ReturnType<typeof geminiOption>
}

/** Which agy child a session runs in: the one with agy's tools, or the tool-less one (cfg.tools 'none'). */
type Kind = 'tools' | 'none'
const kindOf = (cfg: Pick<RunConfig, 'tools'>): Kind => (cfg.tools === 'none' ? 'none' : 'tools')

interface Connection {
  kind: Kind
  /**
   * Server request ids restart in every child, so provider request ids carry the adapter's instance and this
   * generation: a resumed run's request ids are stored (pending_requests is unique per run and id), and a repeat
   * after a relaunch would be taken for the old, answered request and never shown.
   */
  tag: string
  child: ChildLike
  rpc: JsonRpcClient
  ready: Promise<void>
  initialized: boolean
  gone: boolean
  permissionDeliveries: Map<RequestId, string>
  /**
   * The extra folders each session agy has loaded in this child was opened or last resumed with, by ACP session id.
   * Kept after Orbit lets a session go (stop, a terminal handoff): agy still holds it, and a resume there would keep a
   * removed folder (leaveStale).
   */
  loaded: Map<string, string[]>
  /** Starts, resumes and messages being prepared on this child: a retired child never ends under one (endIfRetired). */
  holders: number
  /** Rejects with why the child is gone, once it is. */
  ended: Promise<never>
  end: (err: Error) => void
  stderrTail: string[]
  /** Tool-less child only: each session's guard, made on first use, since a commands report can beat session/new's answer. */
  guards: Map<string, ToollessGuard>
  /** Each session's last reported commands, by ACP session id: a report can beat session/new's answer too. */
  commands: Map<string, ReportedCommand[]>
}

const providerRequestIdFor = (conn: Connection, id: RequestId): string => `g${conn.tag}:${String(id)}`

/** Whether `p` (which never rejects) settles within `ms`. */
const settledWithin = (p: Promise<void>, ms: number): Promise<boolean> =>
  withDeadline(p, ms, 'not settled').then(
    () => true,
    () => false,
  )

/** Answers a server request once and for all: the id is forgotten, so the client keeps no record of it. */
function settle(rpc: JsonRpcClient, id: RequestId, result: unknown): void {
  rpc.respond(id, result)
  rpc.forget(id)
}

function timeoutMessage(method: string, ms: number): string {
  const span = ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`
  return `agy acp did not respond to ${method} within ${span}`
}

/**
 * A user message as ACP content: each attached image inline, then one text block: every other file (PDFs among them)
 * as fileLine lines naming their saved paths, ahead of the text, for agy to read from disk (it records the block as
 * sent, so the thread reads the files back by name; a resource_link would be recorded as a bare `@[path]`). The block
 * is left out when both are empty and images carry the message.
 */
async function promptBlocks(message: UserMessage): Promise<PromptBlock[]> {
  const { images } = message
  const pictures = images.filter((i) => !isFile(i))
  const loaded = pictures.length ? await loadAttachments(pictures) : []
  const said = withFileLines(message.text, images)
  return [
    ...loaded.map((i): PromptBlock => ({ type: 'image', mimeType: i.mediaType, data: i.data })),
    ...(said || images.length === 0 ? [{ type: 'text' as const, text: said }] : []),
  ]
}

/** The values a select option offers, or null when agy did not list it. */
export function offered(options: ConfigOption[] | undefined, id: string): string[] | null {
  const opt = options?.find((o) => o.id === id)
  return opt?.options ? opt.options.map((o) => o.value) : null
}

/**
 * Drives the Antigravity CLI (`agy acp`) over the Agent Client Protocol: one long-lived child per Orbit process, one ACP
 * session per run. Permission profiles are applied per session. `full` answers every permission request with its
 * allow-once option. `auto` runs the session in agy's own auto mode (sessionMode), which asks only before what it
 * judges irreversible; of what it does ask, Orbit's session tools are allowed in-band, as is a known edit tool's request
 * when every file it names is inside the run's folder and none is a protected config or hook location
 * (`autoAllowsEdit`), as Codex's auto lets workspace writes through. Anything else comes to Chad. What agy approves
 * itself never reaches Orbit, as Claude's classifier decisions do not: those checks see only what agy asks. A
 * tool-less session (cfg.tools 'none', Tasks') runs in a second child as Orbit's tool-less agent (agentDef.ts): no MCP
 * servers, every permission request denied whatever the profile, and a turn that calls a tool anyway, or a session
 * offering a command beyond that agent's, is stopped and its run failed.
 */
export class GeminiAdapter implements ProviderAdapter {
  readonly provider = 'gemini' as const
  private readonly quitting = new AbortController()
  private conns: Partial<Record<Kind, Connection>> = {}
  private sessions = new Map<string, Session>()
  private sessionToRun = new Map<string, string>()
  /** Each run's session/resume still out, so a second resume waits on it rather than sending another. */
  private resuming = new Map<string, Promise<void>>()
  /**
   * How many times each run's prepared messages were dropped (a refused prompt or tool-less session: they were meant
   * for the turn that failed; stop(): the session is let go, as Tasks does on a timeout or quit). A message being
   * prepared when it moves is dropped. Kept for the adapter's life (one number per run). Chad's Stop refuses what is
   * being prepared through the send's own signal instead, so the run records it as not sent.
   */
  private drops = new Map<string, number>()
  private requests = new Map<string, OpenRequest>()
  /** Keys of requests already answered, so a repeat answer is a no-op, even after the request closed. */
  private answered = new Set<string>()
  private hub = new EventHub()
  private connGen = 0
  /**
   * Retired children not ended yet (retire): a session left each for a new one with another list of extra folders
   * (leaveStale), so new sessions open in the new child, and each ends as soon as nothing is out on it (endIfRetired).
   * Dispose ends them too; one leaves the set as it is marked gone.
   */
  private retiredConns = new Set<Connection>()
  /** The agy binary: opts.binPath, else looked up once (resolveGeminiBin) and again after a failed lookup. */
  private bin = retryingLookup(() => (this.opts.binPath ? Promise.resolve(this.opts.binPath) : resolveGeminiBin(this.env)))
  private env: NodeJS.ProcessEnv
  private instanceId: string

  constructor(private opts: GeminiAdapterOptions) {
    this.env = opts.env ?? process.env
    this.instanceId = opts.instanceId ?? randomUUID().slice(0, 8)
  }

  onEvent(cb: (runId: string, e: NormalizedEvent) => void): () => void {
    return this.hub.onEvent(cb)
  }

  readHistory(nativeRef: string): Promise<ProviderHistory | null> {
    return (this.opts.readHistory ?? readGeminiHistory)(nativeRef)
  }

  async checkLaunch(requiredCommands: readonly string[]): Promise<void> {
    if (!this.conns.tools || this.conns.tools.gone) {
      try {
        assertGeminiBin(await this.bin.get())
      } catch (err) {
        this.bin.reset()
        throw err
      }
    }
    assertCommandsOnPath(requiredCommands, this.env)
  }

  /**
   * Opens an ACP session in the run's folder, configures it, then sends the first message as its first turn. A fork
   * (cfg.forkFrom) opens with session/fork instead, which takes session/new's parameters for the new session: agy
   * carries the source's context over under a new id and never writes the source's record, whether or not the source
   * is loaded in this child, and a fork resumed in a new child keeps it (probed 2026-12-07, agy 1.5.25). The fork's own
   * record holds only its own turns. A source live here whose stopped turn agy has not ended yet is waited on as a send
   * to it would be, so the fork never copies that turn's tail.
   */
  async start(cfg: RunConfig, firstMessage: OutgoingMessage, signal?: AbortSignal): Promise<{ nativeRef: string }> {
    const mark = this.dropsOf(cfg.runId)
    if (cfg.forkFrom && !(await this.drained(this.sessions.get(this.sessionToRun.get(cfg.forkFrom) ?? '')))) {
      throw new Error('agy has not ended the stopped turn of the session being forked yet; fork again in a moment')
    }
    const conn = await this.holdChild(kindOf(cfg), signal)
    try {
      // An ordinary Stop keeps the new session for the next message. A withdrawn grant must not attach it.
      const setup = firstMessage.startSignal
      setup?.throwIfAborted()
      const params = await unlessAborted(this.sessionParams(cfg), setup)
      setup?.throwIfAborted()
      firstMessage.beforeCreate?.()
      const res = (await (cfg.forkFrom ? this.call(conn, 'session/fork', { sessionId: cfg.forkFrom, ...params }, setup)
        : this.call(conn, 'session/new', params, setup))) as {
        sessionId: string
        configOptions?: ConfigOption[]
      }
      setup?.throwIfAborted()
      conn.loaded.set(res.sessionId, cfg.extraFolders ?? [])
      const options = await this.prepare(conn, res.sessionId, res.configOptions, cfg, setup)
      setup?.throwIfAborted()
      const session = this.addSession(conn, cfg, res.sessionId, options)
      this.emit(cfg.runId, { type: 'run.started', nativeRef: res.sessionId })
      await this.prompt(session, firstMessage, mark, signal)
      return { nativeRef: res.sessionId }
    } finally {
      this.releaseChild(conn)
    }
  }

  /** Sends a message: a new turn when the session is idle, steering when a turn runs (agy folds it into that turn). */
  async send(runId: string, message: OutgoingMessage, signal?: AbortSignal): Promise<void> {
    const session = this.sessions.get(runId)
    if (!session) throw new MessageNotDispatchedError(`No live Gemini session for run ${runId}`)
    await this.prompt(session, message, this.dropsOf(runId), signal)
  }

  /**
   * Idempotent: a live session stands, and a resume of the run already out is waited on rather than sent again. Except
   * when the child that would serve it loaded the session with other extra folders than `cfg`'s (the supervisor
   * resumes with the run's saved list before every send): see leaveStale. One waited on may have opened the session
   * with an older list than `cfg`'s, so once it is done this resume is judged again, and moves the session if so.
   */
  async resume(cfg: RunConfig & { nativeRef: string }, signal?: AbortSignal, beforeResume?: () => void): Promise<void> {
    this.leaveStale(cfg.runId, cfg.nativeRef, cfg)
    if (this.sessions.has(cfg.runId)) return
    const pending = this.resuming.get(cfg.runId)
    if (pending) {
      try {
        await unlessAborted(pending, signal)
      } catch (err) {
        assertNotStopped(signal)
        throw err
      }
      return this.resume(cfg, signal, beforeResume)
    }
    const resumed = this.resumeSession(cfg, signal, beforeResume).finally(() => this.resuming.delete(cfg.runId))
    this.resuming.set(cfg.runId, resumed)
    return resumed
  }

  /**
   * agy's session/resume of a session already loaded in its child takes an added folder but never drops a removed one,
   * while a resume in a new child holds exactly the list given (probed 2026-12-09, agy 1.5.27). So when the child that
   * would serve the run (its live session's, else the current one) loaded session `nativeRef` with other extra folders
   * than `cfg`'s, whether or not Orbit still holds the session there, that child is retired (retire) and a live session
   * in it is let go: the resume that follows opens the session in a new child. A session mid-turn keeps its child, so a
   * send steers the turn as before and the send after it moves the session. A tool-less run names no extra folders
   * (RunConfig.extraFolders), so it never moves.
   */
  private leaveStale(runId: string, nativeRef: string, cfg: Pick<RunConfig, 'tools' | 'extraFolders'>): void {
    const want = cfg.extraFolders ?? []
    const stale = (conn: Connection) => {
      const had = conn.loaded.get(nativeRef)
      return had !== undefined && !sameFolders(had, want)
    }
    const live = this.sessions.get(runId)
    if (live) {
      if (live.turn || live.draining || !stale(live.conn)) return
      this.forget(live)
      this.retire(live.conn)
    }
    const current = this.conns[kindOf(cfg)]
    if (current && stale(current)) this.retire(current)
  }

  /**
   * The run's extra folders changed: an idle live session whose child loaded it with another list leaves that child now
   * (leaveStale), so the child can end without waiting for the next send, whose resume opens the session in a new one.
   */
  foldersChanged(runId: string, extraFolders: string[]): void {
    const live = this.sessions.get(runId)
    if (live) this.leaveStale(runId, live.sessionId, { ...live.cfg, extraFolders })
  }

  /**
   * Opens the run's session in the current child. One retired while this was out (another run's folder change) would
   * end with the session as it is released, so the resume is made again in the child that serves now.
   */
  private async resumeSession(cfg: RunConfig & { nativeRef: string }, signal?: AbortSignal, beforeResume?: () => void): Promise<void> {
    for (;;) {
      const conn = await this.holdChild(kindOf(cfg), signal)
      try {
        // Judged on this resume's own report: a fresh guard, before agy can report (a failure already recorded sticks).
        if (conn.kind === 'none') {
          conn.guards.get(cfg.nativeRef)?.assert()
          conn.guards.set(cfg.nativeRef, new ToollessGuard(TOOLLESS_MESSAGES))
        }
        const params = await this.sessionParams(cfg)
        beforeResume?.()
        // Written before the call: agy may load the session with this list even when the answer fails or times out, so
        // a later list without one of these folders moves the session to a new child (leaveStale).
        conn.loaded.set(cfg.nativeRef, cfg.extraFolders ?? [])
        const res = (await this.call(conn, 'session/resume', { sessionId: cfg.nativeRef, ...params }, signal)) as {
          configOptions?: ConfigOption[] | null
        }
        // A resumed session comes back in whatever mode and thinking level it was left in, so it is configured again.
        const options = await this.prepare(conn, cfg.nativeRef, res.configOptions ?? undefined, cfg, signal)
        assertNotStopped(signal)
        if (this.retiredConns.has(conn)) continue
        // A session that went live meanwhile (a start on the run) is never replaced.
        if (!this.sessions.has(cfg.runId)) this.addSession(conn, cfg, cfg.nativeRef, options)
        return
      } finally {
        this.releaseChild(conn)
      }
    }
  }

  /**
   * Where a new, forked or resumed session runs. A run with tools also loads its folder's foreign skills (agy reads
   * `<dir>/.agents/skills` from each additional directory) and gets Orbit's session tools as an ACP stdio MCP server,
   * with the server's instructions appended to the session's system prompt: agy shows its model a server's tools but
   * never its instructions. agy reads the append from `_meta.antigravity.systemPrompt` on session/new, session/fork and
   * session/resume alike (probed 2026-12-07, agy 1.5.25), adding it to its own prompt, never replacing it. A session
   * keeps the append it was created with and each resume replaces the last resume's, so a resumed one holds it twice
   * at most; resume still sends it, for a session created before Orbit sent it. A session that carries an MCP server
   * already runs as agy's agent-script trajectory, so the append leaves that unchanged. The run's extra folders follow
   * the injection folder as additional directories, part of the session's workspace.
   * A tool-less run gets none of these.
   */
  private async sessionParams(cfg: RunConfig) {
    const tools = sessionToolsFor(cfg, 'gemini')
    const params = {
      cwd: cfg.folder,
      mcpServers: tools ? [{ name: SESSION_TOOLS_SERVER, ...tools, env: [] }] : [],
      ...(tools && { _meta: { antigravity: { systemPrompt: { append: this.opts.sessionToolsInstructions?.() ?? INSTRUCTIONS } } } }),
    }
    const dirs = await this.addedDirs(cfg)
    return dirs.length ? { ...params, additionalDirectories: dirs } : params
  }

  /**
   * The folders a session works in beside its own: the injection folder, then the run's extra folders. A tool-less
   * run has neither (it names no extra folders, RunConfig.extraFolders).
   */
  private async addedDirs(cfg: RunConfig): Promise<string[]> {
    const folder = skillsFolder(cfg)
    return [...(folder === null ? [] : [(await this.opts.injectSkills(folder)).dir]), ...(cfg.extraFolders ?? [])]
  }

  /** The session's last reported commands; null with no live session for the run, or before agy has reported any. */
  async commands(runId: string): Promise<ReportedCommand[] | null> {
    const session = this.sessions.get(runId)
    return session?.conn.commands.get(session.sessionId) ?? null
  }

  /**
   * Ends the running turn: its open requests are answered cancelled (as ACP requires), the text so far is kept as a
   * partial message, and session/cancel goes out. A message still being prepared (the run starting, images loading) is
   * never sent: the supervisor aborted its send's signal as the Stop began. Never throws; the late cancelled resolution
   * is dropped.
   */
  async interrupt(runId: string): Promise<void> {
    const session = this.sessions.get(runId)
    const turn = session?.turn
    if (!session || !turn) return
    this.flush(session, turn, false)
    this.cancelTurn(session, turn)
  }

  currentStopTurn(runId: string, nativeRef: string): string | undefined {
    const session = this.sessions.get(runId)
    if (session?.sessionId === nativeRef && !session.conn.gone && !session.conn.rpc.closed && !session.turn?.over) {
      return session.turn?.id
    }
  }

  async interruptCurrentTurn(runId: string, nativeRef: string, turnId: string, beforeWrite: () => void): Promise<boolean> {
    if (this.currentStopTurn(runId, nativeRef) !== turnId) return false
    const session = this.sessions.get(runId)!
    const turn = session.turn!
    this.flush(session, turn, false)
    if (this.currentStopTurn(runId, nativeRef) !== turnId) return false
    beforeWrite()
    this.cancelTurn(session, turn)
    return true
  }

  /** Whether the session has no stopped turn agy is still ending, waiting a while for one that it is. */
  private async drained(session: Session | undefined): Promise<boolean> {
    return session?.draining ? settledWithin(session.draining, this.opts.drainTimeoutMs ?? DRAIN_MS) : true
  }

  private dropsOf(runId: string): number {
    return this.drops.get(runId) ?? 0
  }

  private dropPrepared(runId: string): void {
    this.drops.set(runId, this.dropsOf(runId) + 1)
  }

  /** Ends a turn agy may still be running: its requests are answered cancelled, session/cancel goes out, and it drains. */
  private cancelTurn(session: Session, turn: Turn): void {
    turn.cancelDelivery?.()
    this.endTurn(session, turn)
    this.cancelRequests(session.runId, turn)
    // agy resolves a cancelled prompt within milliseconds; one it never resolves stops holding the session after a while.
    const draining = settledWithin(turn.settled, DRAIN_CAP_MS).then(() => {
      if (session.draining === draining) session.draining = null
    })
    session.draining = draining
    try {
      session.conn.rpc.notify('session/cancel', { sessionId: session.sessionId })
    } catch (err) {
      console.warn(`[orbit] gemini session/cancel for run ${session.runId} failed: ${(err as Error).message}`)
    }
  }

  currentRequest(runId: string, providerRequestId: string) {
    const req = this.requests.get(`${runId}:${providerRequestId}`)
    const session = this.sessions.get(runId)
    if (!req || session?.turn !== req.turn || session.conn !== req.conn || req.turn.over ||
        req.conn.gone || req.conn.rpc.closed || req.conn.permissionDeliveries.get(req.rpcId) !== req.generation) return
    return { generation: req.generation, request: req.request }
  }

  async answer(runId: string, providerRequestId: string, answer: RequestAnswer, generation?: string): Promise<void> {
    const key = `${runId}:${providerRequestId}`
    if (generation !== undefined && this.currentRequest(runId, providerRequestId)?.generation !== generation) {
      throw new RequestChangedError('Gemini request changed')
    }
    if (this.answered.has(key)) return // a repeat answer is a no-op: agy got exactly one
    const req = this.requests.get(key)
    if (!req || req.conn.gone) throw new RequestGoneError(`No open Gemini request ${providerRequestId} for run ${runId}`)
    if (answer.kind !== 'approval') throw new Error(`Gemini request ${providerRequestId} needs a decision, not answers`)
    if (answer.decision === 'acceptAlways' && req.generation !== answer.generation) throw new Error('Gemini approval changed')
    if (answer.decision === 'acceptForSession') throw new Error('Gemini approvals cannot be allowed for the session: allow once or deny')
    const option = answer.decision === 'acceptAlways' ? req.always : answer.decision === 'accept' ? req.once : req.deny
    if (!option && answer.decision === 'acceptAlways') throw new Error('Gemini did not offer a persistent option')
    if (!option && answer.decision === 'accept') throw new Error(`Gemini request ${providerRequestId} offers no allow-once option`)
    this.requests.delete(key)
    this.answered.add(key)
    req.conn.permissionDeliveries.delete(req.rpcId)
    const sessionId = this.sessions.get(runId)?.sessionId
    const params = req.request.params as { toolCall?: PermissionToolCall }
    if (sessionId && answer.decision === 'decline') {
      const operation = trackerWrite(params.toolCall?.name)
      if (operation) this.opts.trackerRefused?.(sessionId, operation)
    }
    settle(req.conn.rpc, req.rpcId, option ? selected(option) : CANCELLED)
    this.emit(runId, { type: 'request.closed', providerRequestId })
  }

  /** The run's session is open in Orbit's agy child. ProviderAdapter.runsAgent. */
  runsAgent(runId: string): boolean {
    return this.sessions.has(runId)
  }

  async stop(runId: string): Promise<void> {
    // A start still opening the session never sends its first message, and a resume still out is waited on, so the
    // session it opens is the one forgotten.
    this.dropPrepared(runId)
    await this.interrupt(runId)
    await this.resuming.get(runId)?.catch(() => {})
    const session = this.sessions.get(runId)
    if (session) this.forget(session)
  }

  /** Lets a session go: nothing more is sent to it, and the run's next resume opens it afresh. */
  private forget(session: Session): void {
    this.sessions.delete(session.runId)
    this.sessionToRun.delete(session.sessionId)
    session.conn.guards.delete(session.sessionId)
    session.conn.commands.delete(session.sessionId)
    this.hub.forget(session.runId)
  }

  /**
   * Retires a child a session left for another list of extra folders: new sessions open in a new child, and this one
   * ends once nothing is out on it (endIfRetired), now or when the last turn or call out on it settles. Its idle
   * sessions then go with it, as when a child dies while idle, and their next resume opens them in the new child.
   */
  private retire(conn: Connection): void {
    if (this.conns[conn.kind] === conn) delete this.conns[conn.kind]
    this.retiredConns.add(conn)
    this.endIfRetired(conn)
  }

  /**
   * Ends a retired child with nothing out on it and no start, resume or message being prepared on it (holders). One
   * whose output closed is dying: onChildGone fails its runs mid-turn.
   */
  private endIfRetired(conn: Connection): void {
    if (this.retiredConns.has(conn) && !conn.gone && !conn.rpc.closed && conn.rpc.inFlight === 0 && conn.holders === 0) this.disposeConnection(conn)
  }

  /** The child for `kind` (connect), held until releaseChild: a retire meanwhile does not end it (endIfRetired). */
  private async holdChild(kind: Kind, signal?: AbortSignal): Promise<Connection> {
    const stop = signal ? AbortSignal.any([signal, this.quitting.signal]) : this.quitting.signal
    try {
      for (;;) {
        stop.throwIfAborted()
        const conn = await this.connect(kind, stop)
        // Retired, or ended, while its handshake was awaited: the current child serves instead.
        stop.throwIfAborted()
        if (!conn.gone && !this.retiredConns.has(conn)) return this.holdConn(conn)
      }
    } catch (err) {
      assertNotStopped(signal)
      throw err
    }
  }

  /** Holds `conn` until releaseChild: a retire meanwhile does not end it (endIfRetired). */
  private holdConn(conn: Connection): Connection {
    conn.holders++
    return conn
  }

  private releaseChild(conn: Connection): void {
    conn.holders--
    this.endIfRetired(conn)
  }

  /**
   * Orbit's terminal takes the run's conversation: Orbit forgets its live session for it, so nothing more is sent there
   * and the next send after the terminal resumes the conversation afresh from what agy saved (the TUI's turns too).
   * agy's shared ACP child has no per-conversation process to stop.
   */
  async stepAside(runId: string, signal?: AbortSignal): Promise<void> {
    // A turn just stopped may still be ending in agy: the TUI must not resume the conversation under it.
    if (!(await unlessAborted(this.drained(this.sessions.get(runId)), signal))) throw new Error(TERMINAL_STILL_ENDING)
    await this.stop(runId)
  }

  /**
   * agy's TUI on the run's conversation, in its folder with Orbit's injected skills and the run's extra folders, as a
   * session gets them (addedDirs). agy's TUI takes no MCP server or model on its command line, so it runs with the
   * user's own MCP servers and its own model choice.
   */
  async terminalLaunch(cfg: RunConfig & { nativeRef: string }): Promise<TerminalLaunch> {
    const dirs = await this.addedDirs(cfg)
    return {
      file: await this.bin.get(),
      args: ['--conversation', cfg.nativeRef, ...dirs.flatMap((dir) => ['--add-dir', dir])],
      env: { ...process.env, ...this.env },
    }
  }

  /** Kills the agy children on quit. Runs are not failed: the sessions live on for resume. */
  dispose(): void {
    this.quitting.abort(new Error('agy acp stopped'))
    for (const conn of [...Object.values(this.conns), ...this.retiredConns]) this.disposeConnection(conn)
  }

  private disposeConnection(conn: Connection): void {
    conn.gone = true
    this.retiredConns.delete(conn)
    const err = new Error('agy acp stopped')
    conn.end(err)
    conn.rpc.close(err)
    if (this.conns[conn.kind] === conn) delete this.conns[conn.kind]
    this.clearSessions(conn)
    conn.child.kill()
  }

  /**
   * Applies the run's settings to a new or resumed session: model, thinking level, and its mode, whatever mode the
   * session or agy's own settings carry (sessionMode). A model, level or mode the account does not offer fails with what
   * it does offer, never a silent fallback.
   */
  private async configure(conn: Connection, sessionId: string, options: ConfigOption[] | undefined, cfg: RunConfig, signal?: AbortSignal): Promise<ConfigOption[] | undefined> {
    const model = geminiModelId(cfg.model)
    const effort = geminiEffort(cfg.model, cfg.effort)
    options = await this.setOption(conn, sessionId, options, 'model', model, 'model', signal)
    if (effort) options = await this.setOption(conn, sessionId, options, 'thought_level', effort, 'effort', signal)
    return this.setOption(conn, sessionId, options, 'mode', this.sessionMode(cfg), 'mode', signal)
  }

  /**
   * agy's mode for a session. Orbit's `auto` is agy's own `auto` (it approves edits and safe commands and asks before
   * irreversible actions), as Claude's auto is its classifier. Everything else runs in agy's `default`, where it asks
   * before every edit and command: `full` answers each request itself, a tool-less session denies each, and
   * ORBIT_FORCE_PROMPTS surfaces each.
   */
  private sessionMode(cfg: RunConfig): 'auto' | 'default' {
    return cfg.permissionProfile === 'auto' && kindOf(cfg) !== 'none' && !this.forcePrompts ? 'auto' : 'default'
  }

  /** Sets one of the session's config options, refusing a value agy did not offer and saying what a refusal was. */
  private async setOption(conn: Connection, sessionId: string, options: ConfigOption[] | undefined, configId: string, value: string, what: string, signal?: AbortSignal): Promise<ConfigOption[] | undefined> {
    const values = offered(options, configId)
    if (values && !values.includes(value)) {
      throw new Error(`Gemini ${what} ${value} is not available on this account. It offers: ${values.join(', ')}`)
    }
    try {
      const result = (await this.call(conn, 'session/set_config_option', { sessionId, configId, value }, signal)) as { configOptions?: ConfigOption[] } | null
      // The available thinking levels can change with the model (Claude on Antigravity offers Max).
      return result?.configOptions ?? options
    } catch (err) {
      if (err instanceof JsonRpcError) throw new Error(`Gemini ${what} ${value} was refused: ${err.message}`)
      throw err
    }
  }

  /**
   * Chad changed the run's effort: the live session's thought_level is set now, in order with the messages sent to it
   * (after one being prepared, before the next), so the next prompt runs at it. A turn already running is not
   * cancelled; whether its remaining steps take the new level is agy's call. A level agy does not offer, or refuses,
   * rejects and the session keeps its level. With no live session, a no-op: the next start or resume configures the
   * run's effort. Compared with the session's level only in its turn, once every change before it has landed, so going
   * back to a level while a change away from it is still out is not skipped. Null (a switch to a model whose default
   * effort Orbit names none) leaves the live session's level as is: thought_level is one of the values agy offers, with
   * no way to name none, and Orbit does not know agy's default for the model. A new or resumed session names none, so
   * agy's own default applies there.
   */
  setEffort(runId: string, effort: string | null, beforeWrite?: () => void): Promise<void> {
    return effort === null ? Promise.resolve() : this.setLive(runId, 'effort', 'thought_level', effort, beforeWrite)
  }

  /**
   * Chad switched the run to another Gemini model: the live session's model option is set now, in order with the
   * messages sent to it, as for effort (setEffort). A model agy does not offer, or refuses, rejects and the session keeps
   * its model. With no live session, a no-op: the next start or resume configures the run's model.
   */
  setModel(runId: string, model: string, beforeWrite?: () => void): Promise<void> {
    return this.setLive(runId, 'model', 'model', model, beforeWrite)
  }

  /** Sets the live session's `configId` to the run's new `field` value, in order with its messages (setEffort, setModel). */
  private async setLive(runId: string, field: 'effort' | 'model', configId: string, value: string, beforeWrite?: () => void): Promise<void> {
    const session = this.sessions.get(runId)
    if (!session) return
    await this.inOrder(session, async () => {
      if (this.sessions.get(runId) !== session || session.cfg[field] === value) return
      const wireValue = field === 'model' ? geminiModelId(value) : value
      beforeWrite?.()
      session.options = await this.setOption(session.conn, session.sessionId, session.options, configId, wireValue, field)
      session.cfg = { ...session.cfg, [field]: value }
    })
  }

  /** Runs `fn` after whatever was sent to the session before it, and holds what comes after until it ends. */
  private async inOrder(session: Session, fn: () => Promise<void>): Promise<void> {
    const before = session.sending
    let release!: () => void
    session.sending = new Promise((r) => (release = r))
    try {
      await before
      await fn()
    } finally {
      release()
    }
  }

  private get forcePrompts(): boolean {
    return this.env['ORBIT_FORCE_PROMPTS'] === '1'
  }

  private addSession(conn: Connection, cfg: RunConfig, sessionId: string, options: ConfigOption[] | undefined): Session {
    const session: Session = { runId: cfg.runId, sessionId, conn, cfg: { ...cfg, effort: geminiEffort(cfg.model, cfg.effort) }, options, turn: null, sending: Promise.resolve(), draining: null }
    this.hub.forget(cfg.runId)
    this.sessions.set(cfg.runId, session)
    this.sessionToRun.set(sessionId, cfg.runId)
    return session
  }

  /**
   * Sends one session/prompt, after any message before it, and once a cancelled turn has drained. It resolves only when
   * the turn ends, so it is never timed or awaited here: its result ends the turn (onPromptEnd), or fails the run
   * (onPromptError). `mark` is the run's drops when the message was sent: a drop since then drops it. A Stop since
   * the send began (`signal` aborted) refuses it (StoppedBeforeSendError), so the run records it as not sent.
   */
  private async prompt(session: Session, message: OutgoingMessage, mark: number, signal?: AbortSignal): Promise<void> {
    // Held from the send on, so its child cannot end under a message being prepared (endIfRetired).
    const conn = this.holdConn(session.conn)
    try {
      await this.preparePrompt(session, message, mark, signal)
    } finally {
      this.releaseChild(conn)
    }
  }

  private preparePrompt(session: Session, message: OutgoingMessage, mark: number, signal?: AbortSignal): Promise<void> {
    return this.inOrder(session, async () => {
      this.assertPromptCurrent(session, mark, signal)
      const prompt = await promptBlocks(message)
      // The injection folder is brought up to date first, so skills added or changed since the session opened are there.
      const folder = skillsFolder(session.cfg)
      if (folder !== null) await this.opts.injectSkills(folder)
      this.assertPromptCurrent(session, mark, signal)
      const drained = await this.drained(session)
      this.assertPromptCurrent(session, mark, signal)
      // Sending now would mix the stopped turn's late output and requests into this one.
      if (!drained) throw new MessageNotDispatchedError('agy has not ended the stopped Gemini turn yet; send again in a moment')
      if (session.conn.kind === 'none') {
        // Fails closed: a tool-less session is only ever sent to under a guard that confirmed its agent.
        const guard = session.conn.guards.get(session.sessionId)
        if (!guard) throw new Error(TOOLLESS_MESSAGES.unguarded)
        guard.assert()
      }
      if (session.turn && message.beforeWrite) throw new Error('The worker is still busy. Wait for it to finish.')
      message.beforeWrite?.()
      let turn = session.turn
      if (!turn) {
        let settle!: () => void
        const settled = new Promise<void>((r) => (settle = r))
        turn = { id: randomUUID(), prompts: 0, settled, settle, over: false, text: '', thought: '', thoughtSaid: null, skipLine: false }
        session.turn = turn
        this.emit(session.runId, { type: 'turn.started', turnId: turn.id })
      } else {
        // A steer: what agy said before it stays its own message, apart from what it says after.
        this.flush(session, turn, false)
      }
      turn.prompts++
      const current = turn
      message.onSteerDispatch?.()
      const request = session.conn.rpc.request('session/prompt', { sessionId: session.sessionId, prompt })
      message.deliveryResult?.(new Promise<boolean>(resolve => {
        current.cancelDelivery = () => resolve(false)
        void request.then(result => {
          const reason = (result as { stopReason?: string } | null)?.stopReason
          resolve(reason !== 'cancelled' && reason !== 'refusal')
        }, () => resolve(false))
      }))
      request
        .then(
          result => this.onPromptEnd(session, current, (result as { stopReason?: string } | null)?.stopReason),
          (err: unknown) => this.onPromptError(session, current, err),
        )
        .finally(() => this.endIfRetired(session.conn))
    })
  }

  private assertPromptCurrent(session: Session, mark: number, signal?: AbortSignal): void {
    // A Stop takes priority over a provider failure or a replaced session during preparation.
    assertNotStopped(signal)
    if (this.sessions.get(session.runId) !== session) {
      throw new MessageNotDispatchedError('The Gemini session changed during preparation. Send the message again.')
    }
    if (this.dropsOf(session.runId) !== mark) {
      throw new MessageNotDispatchedError('Gemini could not send this message because the preceding turn ended during preparation.')
    }
  }

  /** One of the turn's prompts resolved or failed; true while others are still out. */
  private promptDone(turn: Turn): boolean {
    if (--turn.prompts > 0) return true
    turn.settle()
    return false
  }

  /**
   * A prompt resolved. Only the last one outstanding ends the turn (an earlier one resolves end_turn as soon as a steer
   * arrives); any stopReason, cancelled included, completes it with the text so far as the final answer.
   */
  private onPromptEnd(session: Session, turn: Turn, reason?: string): void {
    if (this.promptDone(turn) || turn.over) return
    this.flush(session, turn, true)
    this.endTurn(session, turn)
    this.closeRequests(session.runId, turn)
    // Partial text after a cancellation or refusal is not a successful managed check.
    this.emit(session.runId, { type: 'turn.completed', ...(reason !== 'end_turn' && { interrupted: true }) })
  }

  /**
   * A prompt was refused. The run fails, as a refused Codex steer fails it. When it was a steer, agy still runs the
   * turn under the earlier prompt, so that turn is cancelled: nothing goes on working under a failed run.
   */
  private onPromptError(session: Session, turn: Turn, err: unknown): void {
    const othersOut = this.promptDone(turn)
    // A dying child (its output closed, so the prompt was rejected) fails its runs once, in onChildGone.
    if (turn.over || session.conn.rpc.closed) return
    // Messages being prepared were meant for the turn that failed: they are dropped. A continue after it sends anew.
    this.dropPrepared(session.runId)
    this.flush(session, turn, false)
    if (othersOut) this.cancelTurn(session, turn)
    else {
      this.endTurn(session, turn)
      this.closeRequests(session.runId, turn)
    }
    const why = notSignedIn(err) ? NOT_SIGNED_IN : `Gemini turn failed: ${(err as Error).message}`
    this.emit(session.runId, { type: 'run.failed', message: why })
  }

  private endTurn(session: Session, turn: Turn): void {
    turn.over = true
    if (session.turn === turn) session.turn = null
  }

  /**
   * Emits the agent text gathered since the last flush: a partial message at a tool boundary, the answer at the end.
   * The step moves on, so the next thought is gathered afresh.
   */
  private flush(session: Session, turn: Turn, final: boolean): void {
    // A short thought whose one line never ended still says what the step is about, at the tool call that follows it.
    // So does a heading closing the thought with no line after it.
    const found = final ? null : streamedHeadline(`${turn.thought}\n`, turn.thoughtSaid !== null)
    if (found) this.emitThought(session, turn, found.text)
    this.resetThought(turn)
    if (!turn.text) return
    this.emit(session.runId, { type: 'message', role: 'assistant', text: turn.text, final })
    turn.text = ''
  }

  /** The step moves on: its next thought is gathered afresh. */
  private resetThought(turn: Turn): void {
    turn.thought = ''
    turn.thoughtSaid = null
    turn.skipLine = false
  }

  /**
   * Gathers a chunk of the step's thought, and emits its headline as soon as it is whole (streamedHeadline): agy streams
   * a thought in chunks while the agent thinks, and the headline is what it is thinking about now. Only the line still
   * being written is kept past what was read (a heading split across chunks is whole once its line is), and a line too
   * long to open with a heading is dropped, so a long thought is never held whole.
   */
  private addThought(session: Session, turn: Turn, chunk: string): void {
    if (turn.skipLine) {
      const end = chunk.indexOf('\n')
      if (end < 0) return
      turn.skipLine = false
      chunk = chunk.slice(end)
    }
    turn.thought += chunk
    const found = streamedHeadline(turn.thought, turn.thoughtSaid !== null)
    if (found) {
      // What was read ends at a line's end, or is a whole first line still being written: the rest of that line goes.
      turn.thought = turn.thought.slice(found.read)
      turn.skipLine = turn.thought === ''
      this.emitThought(session, turn, found.text)
    }
    const line = turn.thought.lastIndexOf('\n')
    if (line > 0) turn.thought = turn.thought.slice(line)
    if (turn.thought.trimStart().length > THOUGHT_LINE_READ) {
      turn.thought = ''
      turn.skipLine = true
    }
  }

  /**
   * Emits a headline for the step's thought, unless it is the one the step last said. Text the agent wrote before it is
   * emitted first, as a partial message, so the thought stays the newest (the board drops a thought text follows).
   */
  private emitThought(session: Session, turn: Turn, text: string | null): void {
    if (!text || text === turn.thoughtSaid) return
    turn.thoughtSaid = text
    if (turn.text) {
      this.emit(session.runId, { type: 'message', role: 'assistant', text: turn.text, final: false })
      turn.text = ''
    }
    this.emit(session.runId, { type: 'thought', text })
  }

  /** Answers the run's open requests cancelled, as ACP requires once its turn is cancelled. */
  private cancelRequests(runId: string, turn: Turn): void {
    for (const [key, req] of this.requests) {
      if (req.runId !== runId || req.turn !== turn) continue
      this.requests.delete(key)
      if (req.conn.permissionDeliveries.get(req.rpcId) !== req.generation) continue
      req.conn.permissionDeliveries.delete(req.rpcId)
      this.answered.add(key)
      settle(req.conn.rpc, req.rpcId, CANCELLED)
    }
  }

  /** The turn ended with requests still open: agy no longer waits on them, so their cards close. */
  private closeRequests(runId: string, turn: Turn): void {
    for (const [key, req] of this.requests) {
      if (req.runId !== runId || req.turn !== turn) continue
      this.requests.delete(key)
      if (req.conn.permissionDeliveries.get(req.rpcId) !== req.generation) continue
      req.conn.permissionDeliveries.delete(req.rpcId)
      req.conn.rpc.forget(req.rpcId)
      this.emit(runId, { type: 'request.closed', providerRequestId: key.slice(runId.length + 1) })
    }
  }

  private emit(runId: string, e: NormalizedEvent): void {
    this.hub.emit(runId, e)
  }

  /** A setup call on the child, under a deadline (a prompt is never one: it lasts the turn); agy's sign-in refusal reads as what to do about it. */
  private async call(conn: Connection, method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    try {
      const limit = this.opts.callTimeoutMs ?? CALL_TIMEOUT_MS
      const giveUp = new AbortController()
      const message = timeoutMessage(method, limit)
      const stop = signal ? AbortSignal.any([signal, giveUp.signal]) : giveUp.signal
      return await withDeadline(conn.rpc.request(method, params, stop), limit, message, () => giveUp.abort(new Error(message)))
    } catch (err) {
      assertNotStopped(signal)
      if (notSignedIn(err)) throw new Error(NOT_SIGNED_IN)
      throw err
    } finally {
      this.endIfRetired(conn)
    }
  }

  /** The child for `kind`, spawned when there is none; the tool-less one only once its agent definition is written. */
  private async connect(kind: Kind, stop: AbortSignal): Promise<Connection> {
    if (!this.conns[kind] || this.conns[kind].gone) {
      const bin = await unlessAborted(this.bin.get(), stop)
      stop.throwIfAborted()
      const home = kind === 'none' ? (this.opts.toollessHome ?? defaultToollessHome()) : undefined
      if (home) writeAgent(home, TOOLLESS_AGENT, toollessAgentMarkdown(TOOLLESS_AGENT))
      // Another call may have spawned the child while the lookup ran.
      if (!this.conns[kind] || this.conns[kind].gone) this.conns[kind] = this.spawnConnection(bin, kind, home)
    }
    const conn = this.conns[kind]
    if (conn.initialized) return conn
    this.holdConn(conn)
    try {
      await unlessAborted(conn.ready, stop)
      return conn
    } finally {
      this.releaseChild(conn)
      // Stop ends a pending start only once no other run is waiting for this child.
      if (!conn.initialized && !conn.holders && this.conns[kind] === conn) this.disposeConnection(conn)
    }
  }

  private spawnConnection(bin: string, kind: Kind, cwd: string | undefined): Connection {
    const args = kind === 'none' ? AGY_ACP_TOOLLESS_ARGS : AGY_ACP_ARGS
    const child = this.opts.spawn ? this.opts.spawn(bin, args, cwd) : defaultSpawn(bin, args, this.env, cwd)
    const rpc = new JsonRpcClient(child.stdout, child.stdin, 'agy acp')
    let end!: (err: Error) => void
    const ended = new Promise<never>((_, reject) => (end = reject))
    const conn: Connection = {
      kind,
      tag: `${this.instanceId}.${++this.connGen}`,
      child,
      rpc,
      ready: Promise.resolve(),
      initialized: false,
      gone: false,
      permissionDeliveries: new Map(),
      loaded: new Map(),
      holders: 0,
      ended,
      end,
      stderrTail: collectStderr(child.stderr),
      guards: new Map(),
      commands: new Map(),
    }
    child.on('error', (err) => this.onChildGone(conn, `agy acp at ${bin} failed: ${err.message}`))
    // 'close' (not 'exit') fires after stderr drained, so the tail holds the crash output.
    child.on('close', (code, signal) => this.onChildGone(conn, `agy acp exited (${signal ? `signal ${signal}` : `code ${code}`})`))
    rpc.onNotification = (method, params) => this.onNotification(conn, method, params)
    rpc.onServerRequest = (id, method, params) => this.onServerRequest(conn, id, method, params)
    // The stdio pipes exist before the OS confirms the child started. Only then time its reply.
    const spawned = new Promise<void>((resolve) => child.on('spawn', resolve))
    conn.ready = Promise.race([spawned, ended]).then(async () => {
      await this.call(conn, 'initialize', GEMINI_INITIALIZE)
      conn.initialized = true
    })
    return conn
  }

  /**
   * A child died: its runs mid-turn or waiting on a request fail with the stderr tail. An idle run's session is
   * dropped silently (its next continue resumes the session in a fresh child), except in the tool-less child: its runs
   * are Tasks', whose runner holds one live between batches and learns it is gone only from run.failed, so the next
   * batch resumes the session instead of failing on it. The other child's runs go on.
   */
  private onChildGone(conn: Connection, reason: string): void {
    if (conn.gone) return
    conn.gone = true
    this.retiredConns.delete(conn)
    const err = new Error(withStderr(reason, conn.stderrTail.slice(-STDERR_TAIL)))
    conn.end(err)
    conn.rpc.close(err)
    // A retired child is no longer the current one, but its runs mid-turn fail all the same.
    if (this.conns[conn.kind] === conn) delete this.conns[conn.kind]
    const waiting = new Set([...this.requests.values()].filter((r) => r.conn === conn).map((r) => r.runId))
    const active = [...this.sessions.values()].filter((s) => s.conn === conn && (conn.kind === 'none' || s.turn !== null || waiting.has(s.runId)))
    // What agy said before it died is kept, as an interrupt keeps it.
    for (const s of active) if (s.turn) this.flush(s, s.turn, false)
    this.clearSessions(conn)
    for (const s of active) this.emit(s.runId, { type: 'run.failed', message: err.message })
  }

  /** Forgets the sessions, guards and requests of a child that is gone. */
  private clearSessions(conn: Connection): void {
    conn.guards.clear()
    conn.commands.clear()
    conn.permissionDeliveries.clear()
    for (const s of [...this.sessions.values()]) {
      if (s.conn !== conn) continue
      if (s.turn) s.turn.over = true
      this.sessions.delete(s.runId)
      this.sessionToRun.delete(s.sessionId)
      this.hub.forget(s.runId)
    }
    for (const [key, req] of this.requests) if (req.conn === conn) this.requests.delete(key)
  }

  /** The session an update or request names, while a turn runs in it; null otherwise. */
  /** Whether a run holds a live session on `sessionId`. */
  private added(sessionId: string): boolean {
    const runId = this.sessionToRun.get(sessionId)
    return runId !== undefined && this.sessions.has(runId)
  }

  private live(sessionId: unknown): { session: Session; turn: Turn } | null {
    const runId = typeof sessionId === 'string' ? this.sessionToRun.get(sessionId) : undefined
    const session = runId ? this.sessions.get(runId) : undefined
    return session?.turn ? { session, turn: session.turn } : null
  }

  private onNotification(conn: Connection, method: string, params: unknown): void {
    if (method !== 'session/update') return
    const p = params as { sessionId?: unknown; update?: SessionUpdate }
    const update = p.update
    const at = this.live(p.sessionId)
    if (update?.sessionUpdate === 'available_commands_update' && typeof p.sessionId === 'string') {
      conn.commands.set(p.sessionId, reportedCommands(update.availableCommands) ?? [])
    }
    // A tool-less session's commands are checked whenever reported; its tool calls (or progress on one) while a turn runs.
    if (conn.kind === 'none' && update && typeof p.sessionId === 'string' && (at || update.sessionUpdate === 'available_commands_update')) {
      const err = this.guard(conn, p.sessionId).onUpdate(update)
      if (err) return this.refuseToolless(conn, p.sessionId, err)
    }
    if (!at || !update) return
    const { session, turn } = at
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        if (update.content?.type === 'text' && update.content.text) {
          this.resetThought(turn)
          turn.text += update.content.text
        }
        this.hub.heartbeat(session.runId)
        return
      case 'agent_thought_chunk':
        if (update.content?.type === 'text' && update.content.text) this.addThought(session, turn, update.content.text)
        this.hub.heartbeat(session.runId)
        return
      case 'tool_call': {
        this.flush(session, turn, false)
        const paths = (update.locations ?? []).flatMap((l) => (typeof l.path === 'string' ? [l.path] : []))
        this.emit(session.runId, {
          type: 'tool.started',
          name: update.name ?? update.kind ?? 'tool',
          // An edit reads as its absolute file, as Claude's and agy's own record do: agy's title for one is a path
          // relative to its own working folder.
          summary: acpEditPath(update) ?? update.title ?? '',
          ...(paths.length ? { paths } : {}),
        })
        return
      }
      default:
        // Tool progress, usage, titles and plans prove the turn is alive; the user's own words are never echoed.
        if (update.sessionUpdate !== 'user_message_chunk') this.hub.heartbeat(session.runId)
    }
  }

  private onServerRequest(conn: Connection, id: RequestId, method: string, params: unknown): void {
    const rpc = conn.rpc
    if (method !== GEMINI_PERMISSION_METHOD) {
      rpc.respondError(id, -32601, `Orbit does not handle ${method}`)
      rpc.forget(id)
      return
    }
    const p = params as { sessionId?: unknown; options?: PermissionOption[]; toolCall?: PermissionToolCall }
    const options = Array.isArray(p.options) ? p.options : []
    const once = geminiOption(options, 'allow_once')
    const at = this.live(p.sessionId)
    if (!at || at.session.conn !== conn) {
      // No turn of Orbit's runs there (it was interrupted, or the session is unknown): nothing may be allowed.
      settle(rpc, id, CANCELLED)
      return
    }
    const { session, turn } = at
    const providerRequestId = providerRequestIdFor(conn, id)
    const key = `${session.runId}:${providerRequestId}`
    const generation = randomUUID()
    conn.permissionDeliveries.set(id, generation)
    const resolve = (result: unknown) => {
      if (conn.permissionDeliveries.get(id) !== generation) return
      conn.permissionDeliveries.delete(id)
      settle(rpc, id, result)
    }
    const open = () => {
      if (conn.permissionDeliveries.get(id) !== generation) return
      const always = geminiOption(options, 'allow_always')
      const deny = geminiOption(options, 'reject_once')
      const name = always?.name?.trim()
      const scope = name && !/^(always allow|allow always|always)$/i.test(name)
        ? name : 'Gemini did not specify which future requests this covers.'
      const request = { method, params, ...(always ? { always: { scope, generation } } : {}) }
      this.answered.delete(key)
      this.requests.set(key, { runId: session.runId, conn, rpcId: id, turn, generation, request, once, always, deny })
      this.emit(session.runId, { type: 'request.opened', providerRequestId, kind: 'approval', prompt: request })
    }
    // A redelivered prompt is already awaiting a decision. Replace its live details immediately.
    if (this.requests.has(key)) return open()
    if (session.cfg.tools === 'none') {
      // A tool-less session allows nothing and asks nothing: denied in-band, never a card.
      resolve(denial(options))
      return
    }
    const allowOnce = this.forcePrompts ? undefined : once
    const allow = (option: { optionId: string }) => resolve(selected(option))
    const profile = session.cfg.permissionProfile
    if (allowOnce && profile === 'full') return allow(allowOnce)
    // Orbit's own session tools go through under auto without asking, as they do in Claude's and Codex's auto: they
    // start or list side sessions, on this session's permission profile and in a folder it reaches, read its cost, or
    // read the sessions within its read scope, which the handler enforces whatever was allowed here (sessionTools/tools.ts).
    if (allowOnce && profile === 'auto' && session.cfg.sessionTools && isAutoOrbitTool(p.toolCall?.name)) return allow(allowOnce)
    if (allowOnce && profile === 'auto' && p.toolCall?.kind === 'edit') {
      void autoAllowsEdit([session.cfg.folder, ...(session.cfg.extraFolders ?? [])], p.toolCall)
        .catch(() => false)
        .then((inside) => {
          // The turn ended while the paths resolved (interrupted, or the child died): nothing may be allowed.
          if (turn.over || conn.gone) resolve(CANCELLED)
          else if (inside) allow(allowOnce)
          else open()
        })
      return
    }
    open()
  }

  /**
   * Configures a new or resumed session. A tool-less one is configured only after agy confirms its agent; when either
   * step fails the session is never added, so its guard and reported commands go with it.
   */
  private async prepare(conn: Connection, sessionId: string, options: ConfigOption[] | undefined, cfg: RunConfig, signal?: AbortSignal): Promise<ConfigOption[] | undefined> {
    const guard = conn.kind === 'none' ? this.guard(conn, sessionId) : null
    try {
      assertNotStopped(signal)
      if (guard) await unlessAborted(guard.confirmed(this.opts.agentCheckMs ?? AGENT_CHECK_MS, conn.ended), signal)
      assertNotStopped(signal)
      return await this.configure(conn, sessionId, options, cfg, signal)
    } catch (err) {
      // Kept while a live session (another run's) uses them, so a guard's failure still holds that session closed.
      if (!this.added(sessionId)) {
        conn.commands.delete(sessionId)
        if (guard && conn.guards.get(sessionId) === guard) conn.guards.delete(sessionId)
      }
      throw err
    }
  }

  /** A tool-less session's guard, made on first use by either side. */
  private guard(conn: Connection, sessionId: string): ToollessGuard {
    let guard = conn.guards.get(sessionId)
    if (!guard) conn.guards.set(sessionId, (guard = new ToollessGuard(TOOLLESS_MESSAGES)))
    return guard
  }

  /**
   * A tool-less session showed agy is not running the tool-less agent, and its guard refuses every prompt from now on.
   * A session already added fails now: a message being prepared is never sent, and a running turn is stopped with
   * nothing it said kept (it may already hold what a tool returned). One still opening fails at its next step.
   */
  private refuseToolless(conn: Connection, sessionId: string, err: Error): void {
    const runId = this.sessionToRun.get(sessionId)
    const session = runId ? this.sessions.get(runId) : undefined
    if (session?.conn !== conn) return
    this.dropPrepared(session.runId)
    const turn = session.turn
    if (turn) {
      turn.text = ''
      this.resetThought(turn)
      this.cancelTurn(session, turn)
    }
    this.emit(session.runId, { type: 'run.failed', message: err.message })
  }

}

const TOOLLESS_MESSAGES = {
  wider: (extra: string) => `Gemini's tool-less session offers /${extra}, so agy is not running the ${TOOLLESS_AGENT} agent; the session was stopped`,
  tool: (update: SessionUpdate) => `Gemini called ${update.name ?? update.kind ?? 'a tool'} in a tool-less session; the turn was stopped`,
  unconfirmed: (ms: number) =>
    `agy did not report the commands of Gemini's tool-less session within ${ms}ms, so its ${TOOLLESS_AGENT} agent is unconfirmed; nothing was sent to it`,
  unguarded: `Gemini's tool-less session has no confirmed ${TOOLLESS_AGENT} agent; nothing was sent to it`,
}

const CANCELLED = { outcome: { outcome: 'cancelled' } }
const selected = (option: { optionId: string }) => ({ outcome: { outcome: 'selected', optionId: option.optionId } })

/** The answer that denies a permission request: its reject-once option, else cancelled. */
export const denial = (options: { optionId: string; kind: string }[]): unknown => {
  const reject = options.find((o) => o.kind === 'reject_once')
  return reject ? selected(reject) : CANCELLED
}

function defaultSpawn(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string | undefined): ChildLike {
  assertGeminiBin(bin)
  return spawnChild(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env }, ...(cwd ? { cwd } : {}) })
}
