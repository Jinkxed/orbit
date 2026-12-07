/**
 * Reads Linear tickets, and Claude cloud routines, out of a session's own record (a Claude transcript or a Codex
 * rollout), one line at a time: pairs each Linear tool call with its result and keeps the issues the result names. A
 * call that creates an issue yields `created`; any other Linear call's issues yield `seen`, which only refreshes state.
 * A Claude RemoteTrigger call is paired the same way and its result yields the routines it showed (./routines), and
 * an artifact call the Claude artifacts it published (./claudeArtifacts).
 */
import { isRecord } from '../../shared/guards'
import { oneLine } from '../../shared/text'
import type { Provider } from '../../shared/types'
import {
  isTicketId,
  isTicketStateType,
  TICKET_DESCRIPTION_MAX,
  wholeTicketId,
  type Found,
  type LinearTicket,
  type TicketFinds,
} from '../../shared/tickets'
import { cap } from '../../shared/untrusted'
import { httpUrl, isEvidenceUrl } from '../../shared/urls'
import { parseJsonObject } from '../jsonl'
import { isoAt } from '../outside/thread/tail'
import { addArtifactResult, artifactCall, namesArtifactTool, noArtifactFinds, type ArtifactCall, type ArtifactFinds } from './claudeArtifacts'
import { addRoutineResult, noRoutineFinds, ROUTINE_TOOL_MARK, routineCall, type RoutineCall, type RoutineFinds } from './routines'


/** How long an unanswered call holds the read offset: a call still running gets its result read next pass, while a
 *  call that never got one (a crash, a killed session) stops holding the record back. */
export const PENDING_HOLD_MS = 15 * 60_000

/** How much of a title and of a status is kept. */
export const TICKET_TITLE_MAX = 300
export const TICKET_STATUS_MAX = 60

/**
 * The providers whose records are read for tickets: Claude's and Codex's line shapes. A Gemini record pairs no tool
 * call with its result by id, so it is not read in v1.
 */
export const TICKET_PROVIDERS: readonly Provider[] = ['claude', 'codex']

/** A Codex exec script's issue counts as created only when Linear created it at most this long before the output line
 *  (or up to EXEC_CREATED_AFTER_MS after it, for clock skew): an older issue was only read or updated. */
const EXEC_CREATED_BEFORE_MS = 15 * 60_000
const EXEC_CREATED_AFTER_MS = 60_000

/** How many wrappers (an MCP `{content: [...]}` result, an allSettled `{status, value}`, an array a batch printed) are
 *  opened to reach issues. */
const UNWRAP_DEPTH = 4

/** Base tool names whose results carry issues. */
const LINEAR_TOOLS = ['save_issue', 'create_issue', 'update_issue', 'get_issue', 'list_issues'] as const

/** Text every LINEAR_TOOLS name contains: a line or script without it calls none of them. */
const LINEAR_TOOL_MARK = '_issue'

/** The tool's name without its MCP server: the segment after the last `__` (the server may be a UUID), or the whole
 *  name when it has none (a Codex call naming its server in `namespace`). A leading `linear_` goes too: Codex's apps
 *  connector names the tool `mcp__codex_apps__linear_save_issue`. */
export function baseName(name: string): string {
  const cut = name.lastIndexOf('__')
  const base = cut < 0 ? name : name.slice(cut + 2)
  return base.startsWith('linear_') ? base.slice('linear_'.length) : base
}

const isLinearTool = (base: string): boolean => (LINEAR_TOOLS as readonly string[]).includes(base)

/** Creation is `create_issue`, or `save_issue` without an `id` (with one it updates that issue). */
function createsIssue(base: string, args: unknown): boolean {
  if (base === 'create_issue') return true
  if (base !== 'save_issue') return false
  const input = typeof args === 'string' ? parseJsonObject<Record<string, unknown>>(args) : args
  return isRecord(input) && !(typeof input.id === 'string' && input.id)
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

/**
 * An https page on linear.app itself (the evidence-link rule, which Linear's host passes without subdomains) for this
 * identifier, `/<workspace>/issue/<id>`, not a longer id sharing its prefix: the URL is opened when Chad clicks it.
 */
function isIssueUrl(raw: string, id: string): boolean {
  const url = isEvidenceUrl(raw) ? httpUrl(raw) : null
  return url?.hostname === 'linear.app' && new RegExp(`^/[^/]+/issue/${id}(?:/|$)`).test(url.pathname)
}

/** An issue in a result, with the time Linear created it (ms; NaN when the result did not say) and its Linear uuid
 *  (null when the result did not say). */
interface FoundIssue {
  ticket: LinearTicket
  createdAt: number
  uuid: string | null
}

/** An issue with a ticket id and a title. Its url may be missing (get_issue and list_issues carry none), but one that
 *  is present must be the issue's linear.app page, or the whole issue is dropped. */
function toFound(v: unknown): FoundIssue | null {
  if (!isRecord(v)) return null
  const id = isTicketId(v.identifier) ? v.identifier : isTicketId(v.id) ? v.id : null
  const title = str(v.title)
  const url = str(v.url)
  if (!id || !title || (url !== null && !isIssueUrl(url, id))) return null
  const state = isRecord(v.state) ? v.state : null
  const statusType = v.statusType ?? state?.type
  const description = str(v.description)
  const status = str(v.status) ?? str(state?.name) ?? str(v.state)
  return {
    ticket: {
      id,
      title: cap(title, TICKET_TITLE_MAX),
      description: description ? cap(description, TICKET_DESCRIPTION_MAX) : null,
      url,
      status: status ? oneLine(status, TICKET_STATUS_MAX) || null : null,
      statusType: isTicketStateType(statusType) ? statusType : null,
      updatedAt: isoAt(v.updatedAt),
    },
    createdAt: typeof v.createdAt === 'string' ? Date.parse(v.createdAt) : NaN,
    // Linear's own id: `uuid` in the connector's shape, `id` when that is not the identifier (the API's shape).
    uuid: str(v.uuid) ?? (id === v.id ? null : str(v.id)),
  }
}

/**
 * The issue candidates in a parsed result: a single issue object, {issues: [...]}, {nodes: [...]}, or an array. An MCP
 * result `{content: [{type: 'text', text: '<json>'}, ...]}` (how a Codex exec script prints a tool's return), a
 * fulfilled allSettled entry `{status: 'fulfilled', value}`, and each element of an array (a batch printed whole, from
 * Promise.all or Promise.allSettled) are opened first, up to `depth` levels.
 */
function issueItems(value: unknown, depth: number): unknown[] {
  if (Array.isArray(value)) return depth > 0 ? value.flatMap((item) => issueItems(item, depth - 1)) : value
  if (!isRecord(value)) return []
  if (depth > 0 && Array.isArray(value.content)) {
    return value.content.flatMap((block) =>
      isRecord(block) && typeof block.text === 'string' ? issueItems(parseJsonObject<unknown>(block.text), depth - 1) : [],
    )
  }
  if (depth > 0 && value.status === 'fulfilled' && 'value' in value) return issueItems(value.value, depth - 1)
  if (Array.isArray(value.issues)) return value.issues
  if (Array.isArray(value.nodes)) return value.nodes
  return [value]
}

function foundInResult(text: string): FoundIssue[] {
  return issueItems(parseJsonObject<unknown>(text), UNWRAP_DEPTH)
    .map(toFound)
    .filter((f): f is FoundIssue => f !== null)
}

/** Issues in one tool result's text (issueItems lists the shapes read). */
export function issuesFromResult(text: string): LinearTicket[] {
  return foundInResult(text).map((f) => f.ticket)
}

/**
 * The text pieces of a result: a plain string, blocks of `{type: 'text' | 'input_text', text}`, or an object holding
 * either as its `content` or `output` (a Codex function output's).
 */
export function resultTexts(content: unknown): string[] {
  if (typeof content === 'string') return [content]
  if (Array.isArray(content)) return content.flatMap((block) => (isRecord(block) && typeof block.text === 'string' ? [block.text] : []))
  return isRecord(content) ? resultTexts(content.content ?? content.output) : []
}

/** Whether the script names this ticket id whole (a script naming INT-2426 does not name INT-24). */
const namesId = (script: string, id: string): boolean => wholeTicketId(id).test(script)

const isQuote = (c: string | undefined): boolean => c === '"' || c === "'" || c === '`'

/** Where the string literal opening at `i` closes (its closing quote; the script's end when it never does). */
function stringEnd(script: string, i: number): number {
  let j = i + 1
  while (j < script.length && script[j] !== script[i]) j += script[j] === '\\' ? 2 : 1
  return j
}

/**
 * The script with its comments, `//` to the line's end and `/* ... *\/`, each blanked to a space where they lie outside
 * string literals: an apostrophe in a comment opens no string, and a call commented out is no call.
 */
function withoutComments(script: string): string {
  let out = ''
  // Code and string literals from `copied` on are copied in one slice when a comment (or the end) is reached.
  let copied = 0
  for (let i = 0; i < script.length; i++) {
    const c = script[i]
    if (isQuote(c)) i = stringEnd(script, i)
    else if (c === '/' && (script[i + 1] === '/' || script[i + 1] === '*')) {
      const line = script[i + 1] === '/'
      const close = line ? script.indexOf('\n', i) : script.indexOf('*/', i + 2)
      out += `${script.slice(copied, i)} `
      // A line comment keeps its newline; one that never closes runs to the end.
      i = close === -1 ? script.length : line ? close - 1 : close + 1
      copied = i + 1
    }
  }
  return out + script.slice(copied)
}

/**
 * The object literal starting at `open` (a `{`), as its top level alone: nested objects and arrays dropped, and every
 * string literal emptied unless it is a bare `id` (a quoted key). Null when it does not close. The script has no
 * comments (withoutComments).
 */
function topLevel(script: string, open: number): string | null {
  let depth = 0
  let top = ''
  for (let i = open; i < script.length; i++) {
    const c = script[i]
    if (isQuote(c)) {
      const j = stringEnd(script, i)
      if (depth === 1) top += script.slice(i + 1, j) === 'id' ? `${c}id${c}` : '""'
      i = j
      continue
    }
    if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') {
      if (--depth === 0) return top
    } else if (depth === 1) top += c
  }
  return null
}

/**
 * An `id` key at an object's top level, written `id: x` or as the shorthand `{id}`: in a key's place, first or after a
 * comma, so a value named `id` (`{parentId: id}`) is not one.
 */
const ID_KEY = /(?:^|,)\s*(?:id|"id"|'id'|`id`)\s*(?::|,|$)/

/**
 * Whether an exec script calls a create tool: `create_issue(` with anything, or `save_issue(` with an object literal
 * whose top level has no `id` key and no spread. A tool named only in a regex, a filter or a comment is not a call,
 * and a save_issue whose argument is not a literal cannot be told from an update.
 */
function scriptCreates(source: string): boolean {
  const script = withoutComments(source)
  for (const m of script.matchAll(/([\w$]+)\s*\(\s*/g)) {
    const base = baseName(m[1])
    if (base === 'create_issue') return true
    if (base !== 'save_issue') continue
    const open = m.index + m[0].length
    const top = script[open] === '{' ? topLevel(script, open) : null
    // A spread may carry an id: not a creation that can be told.
    if (top !== null && !ID_KEY.test(top) && !top.includes('...')) return true
  }
  return false
}

interface PendingCall {
  /** The call may create an issue: a creating tool call, or an exec script calling a create tool. */
  creates: boolean
  /** A RemoteTrigger call: its result names routines, not issues. */
  routine?: RoutineCall
  /** An artifact call: its result names a published artifact, not issues. */
  artifact?: ArtifactCall
  /** A Codex exec call's script: its output's issues count as created only by the exec rule (see callCreated). */
  script?: string
  start: number
  /** The call line's timestamp in ms; NaN when the line had none. */
  at: number
}

/**
 * Whether the call created this issue of its result. A tool call did when it creates. An exec script did when it calls
 * a create tool, names neither the issue's identifier nor its uuid (an update or a read passes one), and Linear created
 * the issue shortly before the output line at `at`.
 */
function callCreated({ creates, script }: PendingCall, found: FoundIssue, at: number): boolean {
  if (!creates || script === undefined) return creates
  return (
    !namesId(script, found.ticket.id) &&
    !(found.uuid !== null && script.includes(found.uuid)) &&
    found.createdAt >= at - EXEC_CREATED_BEFORE_MS &&
    found.createdAt <= at + EXEC_CREATED_AFTER_MS
  )
}

export class ToolCallLineReader {
  private readonly pending = new Map<string, PendingCall>()
  private readonly created: Found[] = []
  private readonly seen: Found[] = []
  private readonly routines: RoutineFinds = noRoutineFinds()
  private readonly artifacts: ArtifactFinds = noArtifactFinds()

  /**
   * `nativeRef`: the session whose record this is. A Claude line carrying another `sessionId` (a fork's inherited
   * parent lines, a subagent transcript's parent id) was not this session's doing, so its creations count as seen.
   */
  constructor(
    private readonly provider: Provider,
    private readonly now: () => number = Date.now,
    private readonly nativeRef?: string,
  ) {}

  /** One whole line of the record, starting at byte offset `start`. Never throws. */
  feed(line: string, start: number): void {
    if (!this.worthParsing(line)) return
    try {
      const obj = parseJsonObject<Record<string, unknown>>(line)
      if (!isRecord(obj)) return
      const at = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN
      if (this.provider === 'claude') this.feedClaude(obj, start, at)
      else if (this.provider === 'codex') this.feedCodex(obj, start, at)
    } catch {
      // A shape no one anticipated is skipped like a torn line: the record is someone else's file.
    }
  }

  finds(): TicketFinds {
    return { created: [...this.created], seen: [...this.seen] }
  }

  /** The routines and runs the record's RemoteTrigger results showed. */
  routineFinds(): RoutineFinds {
    return { routines: [...this.routines.routines], lists: [...this.routines.lists], runs: [...this.routines.runs] }
  }

  /** The Claude artifacts the record's artifact calls published, retitled or deleted. */
  artifactFinds(): ArtifactFinds {
    return { published: [...this.artifacts.published], titles: [...this.artifacts.titles], deleted: [...this.artifacts.deleted] }
  }

  /**
   * Where the next read must start: `end`, or the start of the earliest call of interest still waiting for its result when
   * that call's line timestamp is within PENDING_HOLD_MS of now. `more`: the read stopped before the record's end, so
   * any waiting call is held whatever its age (its result is still ahead), unless it is at `from`, where holding would
   * read the same window again.
   */
  resumeAt(end: number, more?: { from: number }): number {
    const cutoff = this.now() - PENDING_HOLD_MS
    let resume = end
    for (const call of this.pending.values()) {
      const held = more ? call.start > more.from : call.at >= cutoff
      if (held && call.start < resume) resume = call.start
    }
    return resume
  }

  /** Cheap prefilter: a Linear tool name, RemoteTrigger or an artifact tool (a call), or a waiting call's id (its result). */
  private worthParsing(line: string): boolean {
    if (line.includes(LINEAR_TOOL_MARK) || line.includes(ROUTINE_TOOL_MARK) || namesArtifactTool(line)) return true
    for (const id of this.pending.keys()) if (line.includes(id)) return true
    return false
  }

  private feedClaude(obj: Record<string, unknown>, start: number, at: number): void {
    const content = isRecord(obj.message) ? obj.message.content : null
    if (!Array.isArray(content)) return
    // The session whose line it is: a fork's inherited lines name the session that made them.
    const by = typeof obj.sessionId === 'string' && obj.sessionId ? obj.sessionId : (this.nativeRef ?? null)
    for (const block of content) {
      if (!isRecord(block)) continue
      if (block.type === 'tool_use') this.call(block.id, block.name, block.input, start, at)
      else if (block.type === 'tool_result') this.result(block.tool_use_id, block.content, at, by, block.is_error === true)
    }
  }

  private feedCodex(obj: Record<string, unknown>, start: number, at: number): void {
    const payload = obj.payload
    if (obj.type !== 'response_item' || !isRecord(payload)) return
    if (payload.type === 'function_call') this.call(payload.call_id, payload.name, payload.arguments, start, at)
    else if (payload.type === 'custom_tool_call' && payload.name === 'exec') this.execCall(payload.call_id, payload.input, start, at)
    else if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
      this.result(payload.call_id, payload.output, at, this.nativeRef ?? null)
    }
  }

  private call(id: unknown, name: unknown, args: unknown, start: number, at: number): void {
    if (typeof id !== 'string' || !id || typeof name !== 'string') return
    const base = baseName(name)
    const routine = routineCall(name, args)
    const artifact = artifactCall(name, args)
    if (routine) this.pending.set(id, { creates: false, routine, start, at })
    else if (artifact) this.pending.set(id, { creates: false, artifact, start, at })
    else if (isLinearTool(base)) this.pending.set(id, { creates: createsIssue(base, args), start, at })
  }

  /** A Codex exec call: a JS script calling tools as `tools.<name>(...)`. It is of interest when it names a Linear tool
   *  of interest, and may create when it calls a create tool (scriptCreates). */
  private execCall(id: unknown, script: unknown, start: number, at: number): void {
    if (typeof id !== 'string' || !id || typeof script !== 'string' || !script.includes(LINEAR_TOOL_MARK)) return
    const bases = [...new Set((script.match(/[\w$]+/g) ?? []).map(baseName))]
    if (!bases.some(isLinearTool)) return
    this.pending.set(id, { creates: scriptCreates(script), script, start, at })
  }

  /**
   * `by`: the session whose line it is, which published any artifact it names. A line of another session than this
   * record's (see the constructor) is foreign: nothing in it was created here. `failed`: the result says the call
   * failed (Claude's is_error); an artifact call that failed published, retitled and deleted nothing.
   */
  private result(id: unknown, content: unknown, at: number, by: string | null, failed = false): void {
    const foreign = this.nativeRef !== undefined && by !== this.nativeRef
    if (typeof id !== 'string') return
    const call = this.pending.get(id)
    if (!call) return
    this.pending.delete(id)
    // A routine is known as of its result line's time; a line without one (a copy of the request) cannot be placed.
    if (call.routine) {
      if (!Number.isNaN(at)) addRoutineResult(call.routine, resultTexts(content), at, this.routines)
      return
    }
    if (call.artifact) {
      if (!failed && !Number.isNaN(at)) addArtifactResult(call.artifact, resultTexts(content), at, by, this.artifacts)
      return
    }
    const lineAt = Number.isNaN(at) ? null : at
    for (const found of resultTexts(content).flatMap(foundInResult)) {
      const creation = callCreated(call, found, at)
      const createdAt = Number.isNaN(found.createdAt) ? null : found.createdAt
      const item: Found = { ticket: found.ticket, at: lineAt, createdAt: createdAt ?? lineAt }
      if (!creation || foreign) this.seen.push(item)
      // A creation's result always carries the issue's page; one without it is not trusted as a ticket.
      else if (found.ticket.url !== null) this.created.push(item)
    }
  }
}
