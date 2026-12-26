/**
 * Reads Linear tickets, and Claude cloud routines, out of a session's own record (a Claude transcript or a Codex
 * rollout), one line at a time: pairs each Linear tool call with its result and keeps the issues the result names. A
 * call that creates an issue yields `created`; any other Linear call's issues yield `seen`, which only refreshes state.
 * A Claude RemoteTrigger call is paired the same way and its result yields the routines it showed (./routines), and
 * an artifact call the Claude artifacts it published (./claudeArtifacts).
 */
import { isDeepStrictEqual } from 'node:util'
import { isRecord, isUuid } from '../../shared/guards'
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
import { linearResultText } from './linearResultText'
import { addRoutineResult, noRoutineFinds, ROUTINE_TOOL_MARK, routineCall, type RoutineCall, type RoutineFinds } from './routines'


/** How long to hold an unanswered call or match a compact creation with its verified URL. */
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
const CODEX_LINEAR_TOOL_MARK = /linear_(?:createissue|retrieveentities)|CreateIssue|RetrieveEntities/

type CodexLinearTool = 'create' | 'retrieve'
const CREATE_ISSUE = 'linear.CreateIssue'
const RETRIEVE_ENTITIES = 'linear.RetrieveEntities'
const FETCH_ISSUE = 'linear.fetch'

const codexLinearNamespace = (namespace: unknown): boolean =>
  namespace == null || namespace === '' || namespace === 'linear' ||
  namespace === 'mcp__codex_apps' || namespace === 'mcp__codex_apps__linear'

function codexLinearTool(name: string, namespace?: unknown): CodexLinearTool | undefined {
  if (!codexLinearNamespace(namespace)) return
  switch (name) {
    case 'mcp__codex_apps__linear_createissue':
    case CREATE_ISSUE: return 'create'
    case 'mcp__codex_apps__linear_retrieveentities':
    case RETRIEVE_ENTITIES: return 'retrieve'
    case 'CreateIssue': return namespace === 'linear' ? 'create' : undefined
    case 'RetrieveEntities': return namespace === 'linear' ? 'retrieve' : undefined
  }
}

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
export function issueWorkspace(raw: string, id: string): string | undefined {
  const url = isEvidenceUrl(raw) ? httpUrl(raw) : null
  if (url?.hostname !== 'linear.app') return
  const [, workspace, resource, key] = url.pathname.split('/')
  return workspace && resource === 'issue' && key === id ? workspace : undefined
}

export function isIssueUrl(raw: string, id: string): boolean {
  return issueWorkspace(raw, id) !== undefined
}

export function issueUuid(issue: Record<string, unknown>): string | undefined {
  const uuid = isUuid(issue.uuid) ? issue.uuid : isUuid(issue.id) ? issue.id : undefined
  return uuid?.toLowerCase()
}

export function issueStatus(issue: Record<string, unknown>): Pick<LinearTicket, 'status' | 'statusType'> {
  const state = isRecord(issue.state) ? issue.state : isRecord(issue.status) ? issue.status : null
  const status = str(state?.name) ?? str(issue.status) ?? str(issue.state)
  const type = state?.type ?? issue.statusType
  return {
    status: status ? oneLine(status, TICKET_STATUS_MAX) || null : null,
    statusType: isTicketStateType(type) ? type : null,
  }
}

/** An issue in a result, with the time Linear created it (ms; NaN when the result did not say) and its Linear uuid
 *  (null when the result did not say). */
interface FoundIssue {
  ticket: LinearTicket
  createdAt: number
  uuid: string | null
}

/** An identifier and its linear.app page, when supplied. Current connector records also carry a stable issue ID. */
function issueEvidence(v: Record<string, unknown>, tool?: CodexLinearTool) {
  const id = isTicketId(v.identifier) ? v.identifier : isTicketId(v.id) ? v.id : null
  const url = str(v.url)
  if (!id || (url !== null && !isIssueUrl(url, id))) return null
  if (tool) {
    if (v.trashed === true) return null
    if (v.url != null && (url === null || !/^https:\/\/linear\.app\//i.test(url) || /[\\\s]/.test(url))) return null
    if ((tool === 'retrieve' || v.entityName !== undefined) && v.entityName !== 'Issue') return null
    if (v.type != null && v.type !== 'Issue') return null
    if (v.identifier != null && v.identifier !== id) return null
    if (v.id != null && v.id !== id && !isUuid(v.id)) return null
    if (v.uuid != null && (!isUuid(v.uuid) || (isUuid(v.id) && v.id.toLowerCase() !== v.uuid.toLowerCase()))) return null
  }
  return {
    id,
    url,
    createdAt: typeof v.createdAt === 'string' ? Date.parse(v.createdAt) : NaN,
    uuid: tool ? issueUuid(v) ?? null : str(v.uuid) ?? (id === v.id ? null : str(v.id)),
  }
}

function toFound(v: Record<string, unknown>, evidence: ReturnType<typeof issueEvidence>, tool?: CodexLinearTool): FoundIssue | null {
  const title = str(v.title)
  if (!evidence || !title || (tool && !title.trim())) return null
  const { id, url, createdAt, uuid } = evidence
  const description = str(v.description)
  return {
    ticket: {
      id,
      title: cap(title, TICKET_TITLE_MAX),
      description: description ? cap(description, TICKET_DESCRIPTION_MAX) : null,
      url,
      ...issueStatus(v),
      updatedAt: isoAt(v.updatedAt),
    },
    createdAt,
    uuid,
  }
}

/**
 * The issue candidates in a parsed result: a single issue object, {issues: [...]}, {nodes: [...]}, or an array. An MCP
 * result `{content: [{type: 'text', text: '<json>'}, ...]}` (how a Codex exec script prints a tool's return), a
 * fulfilled allSettled entry `{status: 'fulfilled', value}`, and each element of an array (a batch printed whole, from
 * Promise.all or Promise.allSettled) are opened first, up to `depth` levels.
 */
export function isToolResultError(value: unknown): boolean {
  return isRecord(value) && (value.isError === true || value.is_error === true)
}

function failedIssueResult(value: unknown, tool?: CodexLinearTool): boolean {
  return isToolResultError(value) || (tool !== undefined && isRecord(value) && (
    (value.isError != null && value.isError !== false) || (value.is_error != null && value.is_error !== false) ||
    value.success === false ||
    (!isTicketStateType(value.statusType) && !(value.entityName === 'Issue' && isTicketId(value.identifier)) &&
      (value.status === 'failed' || value.status === 'rejected' || value.status === 'cancelled')) ||
    !!value.error || (value.errors != null && (!Array.isArray(value.errors) || value.errors.length > 0))
  ))
}

function issueItems(value: unknown, depth: number): unknown[] {
  if (typeof value === 'string') value = parseJsonObject<unknown>(value)
  if (Array.isArray(value)) return depth > 0 ? value.flatMap((item) => issueItems(item, depth - 1)) : value
  if (!isRecord(value) || isToolResultError(value) || isToolResultError(value.content)) return []
  if (depth > 0) {
    if (typeof value.text === 'string') return issueItems(value.text, depth - 1)
    const wrapped = value.content ?? value.output ?? value.structuredContent
    if (Array.isArray(wrapped)) {
      return wrapped.flatMap((block) => isToolResultError(block) ? [] : issueItems(isRecord(block) ? block.text ?? block : block, depth - 1))
    }
    if (wrapped != null) return issueItems(wrapped, depth - 1)
    if (value.status === 'fulfilled' && 'value' in value) return issueItems(value.value, depth - 1)
  }
  if (Array.isArray(value.issues)) return value.issues
  if (Array.isArray(value.nodes)) return value.nodes
  return [value]
}

export function issueRecords(value: unknown): Record<string, unknown>[] {
  // The outer CLI transport can deliver several blocks, each with its own encoded tool result.
  const items = Array.isArray(value)
    ? value.flatMap((block) => issueItems(block, UNWRAP_DEPTH + 1))
    : issueItems(value, UNWRAP_DEPTH)
  return items.filter((item): item is Record<string, unknown> => isRecord(item) && !isToolResultError(item) && !isToolResultError(item.content))
}

function foundInResult(value: unknown): FoundIssue[] {
  return issueRecords(value)
    .map((item) => toFound(item, issueEvidence(item)))
    .filter((f): f is FoundIssue => f !== null)
}

const wrapsResult = (value: Record<string, unknown>): boolean =>
  value.content != null || value.text != null || value.output != null || value.structuredContent != null

function codexIssuePayload(value: unknown, tool: CodexLinearTool): Record<string, unknown>[] | null {
  let items = Array.isArray(value) ? value : [value]
  if (isRecord(value)) {
    if (failedIssueResult(value, tool) || wrapsResult(value)) return null
    const keys = ['issue', 'entities', 'issues', 'nodes'].filter((key) => Object.hasOwn(value, key))
    if (keys.length > 1) return null
    if (keys.length === 1) {
      if (value.id != null || value.identifier != null || value.uuid != null) return null
      const [key] = keys
      if (key === 'issue' && tool === 'create') items = [value.issue]
      else if (key !== 'issue' && (key !== 'entities' || tool === 'retrieve') && Array.isArray(value[key])) items = value[key]
      else return null
    }
  }
  return items.every((item): item is Record<string, unknown> =>
    isRecord(item) && !failedIssueResult(item, tool) && !wrapsResult(item) &&
    (isTicketId(item.identifier) || isTicketId(item.id) || isUuid(item.id) || isUuid(item.uuid))) ? items : null
}

/** Compare only identity and links. The structured representation owns the ticket's other fields. */
function agreesWithText(structured: Record<string, unknown>[], text: Record<string, unknown>[]): boolean {
  if (structured.length !== text.length) return false
  const key = (item: Record<string, unknown>): string | null => {
    const kind = item.entityName ?? item.type ?? 'Issue'
    if (kind !== 'Issue') return JSON.stringify([kind, item.id, item.identifier])
    const evidence = issueEvidence(item, 'create')
    return evidence && JSON.stringify([kind, evidence.id, evidence.uuid])
  }
  const byKey = new Map(structured.map((item) => [key(item), item]))
  if (byKey.has(null) || byKey.size !== structured.length) return false
  for (const display of text) {
    const id = key(display)
    const item = byKey.get(id)
    if (!item || (item.url != null && display.url != null && item.url !== display.url)) return false
    byKey.delete(id)
  }
  return byKey.size === 0
}

/** Undefined is unstructured display prose. Null is a malformed, ambiguous or failed result. */
function codexIssueRecords(value: unknown, tool: CodexLinearTool, depth: number): Record<string, unknown>[] | null | undefined {
  if (depth < 0) return null
  if (typeof value === 'string') {
    const parsed = parseJsonObject<unknown>(value) ?? linearResultText(value)
    if (parsed === null) return null
    if (!parsed) {
      const failed = /^\s*(?:error\b|failed\b|failure\b|write refused\b|access denied\b|permission denied\b|could not\b)/i.test(value) ||
        /^[ \t]*(?:(?:isError|is_error):[ \t]*true\b|success:[ \t]*false\b|errors?:)/im.test(value)
      return failed ? null : undefined
    }
    value = parsed
  }
  if (failedIssueResult(value, tool)) return null
  if (Array.isArray(value) && value.some((block) => isRecord(block) && ('text' in block || block.type === 'text' || block.type === 'input_text'))) {
    return value.length === 1 ? codexIssueRecords(value[0], tool, depth - 1) : null
  }
  if (!isRecord(value)) return codexIssuePayload(value, tool)
  const { text, content, output, structuredContent } = value
  if (wrapsResult(value)) {
    if (value.id != null || value.identifier != null || value.uuid != null || value.issue != null || value.entities != null) return null
    if (text != null) {
      if (content != null || output != null || structuredContent != null || typeof text !== 'string' ||
          (value.type != null && value.type !== 'text' && value.type !== 'input_text')) return null
      return codexIssueRecords(text, tool, depth - 1)
    }
    if (content != null && output != null) return null
    const display = content ?? output
    if (structuredContent == null) return codexIssueRecords(display, tool, depth - 1)
    const structured = codexIssuePayload(structuredContent, tool)
    if (!structured || display == null || (Array.isArray(display) && display.length === 0)) return structured
    const companion = codexIssueRecords(display, tool, depth - 1)
    return companion === undefined || (companion && agreesWithText(structured, companion)) ? structured : null
  }
  return codexIssuePayload(value, tool)
}

// Linear fetch wraps issue metadata in a document. The body is never ticket evidence.
function fetchedIssue(args: Record<string, unknown>, result: Record<string, unknown>) {
  const doc = result.structuredContent
  if (!isRecord(doc) || failedIssueResult(doc, 'retrieve') || !isRecord(doc.metadata)) return
  const meta = doc.metadata
  if (meta.type !== 'Issue' || !isUuid(meta.id) || !isTicketId(meta.identifier) ||
      doc.id !== 'issue:' + meta.identifier || args.id !== doc.id || !str(doc.url) ||
      (meta.url != null && meta.url !== doc.url) || (meta.entityName != null && meta.entityName !== 'Issue')) return
  const blocks = result.content
  if (!Array.isArray(blocks) || blocks.length !== 1 || !isRecord(blocks[0]) || blocks[0].type !== 'text' ||
      failedIssueResult(blocks[0], 'retrieve') || !isDeepStrictEqual(parseJsonObject(blocks[0].text), doc)) return
  return { ...meta, entityName: 'Issue', url: doc.url }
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

/** Whether the script names the whole ticket ID, including its full issue number. */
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

/** Accept simple forwarding of one Codex connector result. With arbitrary scripts, printed data cannot be attributed to a call. */
function codexLinearExec(source: string): CodexLinearTool | undefined {
  const script = withoutComments(source).trim()
  const start = /^(?:text\s*\(\s*|const\s+(\w+)\s*=\s*)await\s+tools(?:\.([\w.]+)|\[\s*"([\w.]+)"\s*\]|\[\s*'([\w.]+)'\s*\])\s*\(/.exec(script)
  if (!start) return
  const [, binding, member, doubleQuoted, singleQuoted] = start
  const tool = codexLinearTool(member ?? doubleQuoted ?? singleQuoted)
  if (!tool) return
  let depth = 1
  for (let i = start[0].length; i < script.length; i++) {
    const c = script[i]
    if (isQuote(c)) i = stringEnd(script, i)
    else if (c === '(') depth++
    else if (c === ')' && --depth === 0) {
      const suffix = script.slice(i + 1)
      const forwards = binding
        ? /^\s*(?:;|\n)\s*text\s*\(\s*(\w+)\s*\)\s*;?$/.exec(suffix)?.[1] === binding
        : /^\s*\)\s*;?$/.test(suffix)
      return forwards ? tool : undefined
    }
  }
}

interface PendingCall {
  /** The call may create an issue: a creating tool call, or an exec script calling a create tool. */
  creates: boolean
  /** A RemoteTrigger call: its result names routines, not issues. */
  routine?: RoutineCall
  /** An artifact call: its result names a published artifact, not issues. */
  artifact?: ArtifactCall
  /** A current Codex Linear tool, with a result attributed to this call. */
  linear?: CodexLinearTool
  /** Overlapping forwarding scripts may share candidates, but each result has only one copy. */
  forwarded?: { records: Record<string, unknown>[]; used: boolean }[]
  /** Arguments to a direct creation call, checked only to exclude echoed identities. */
  input?: string
  /** A Codex exec call's script, used to rule out echoed issue identifiers. */
  script?: string
  start: number
  /** The call line's timestamp in ms; NaN when the line had none. */
  at: number
}

export interface TicketReaderState {
  receipts?: CompactCreation[]
  /** Replayed calls before a Codex fork's own creation belong to its parent. */
  forkAt?: number
  /** Older forks replay a foreign session header without an explicit fork time. */
  inherited?: true
}

interface CompactCreation {
  id: string
  /** Competing receipts for one key leave it ambiguous. */
  uuid: string | null
  createdAt: number | null
  start: number
  at: number
}

function asFound(found: FoundIssue, at: number, creationAt = at): Found {
  return {
    ticket: found.ticket,
    at: Number.isNaN(at) ? null : at,
    createdAt: Number.isNaN(found.createdAt) ? (Number.isNaN(creationAt) ? null : creationAt) : found.createdAt,
    ...(isUuid(found.uuid) ? { uuid: found.uuid.toLowerCase() } : {}),
  }
}

const createdNear = (createdAt: number, at: number): boolean =>
  createdAt >= at - EXEC_CREATED_BEFORE_MS && createdAt <= at + EXEC_CREATED_AFTER_MS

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
    createdNear(found.createdAt, at)
  )
}

export class ToolCallLineReader {
  private readonly pending = new Map<string, PendingCall>()
  private readonly compact = new Map<string, CompactCreation>()
  // A lookup in this read may omit the title. Never persist it with the pending identity.
  private nativeReceipts?: WeakMap<CompactCreation, { title: string; creation?: Found }>
  private forkAt?: number
  private inherited = false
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
    state?: TicketReaderState,
  ) {
    if (provider === 'codex' && typeof state?.forkAt === 'number' && Number.isFinite(state.forkAt)) this.forkAt = state.forkAt
    this.inherited = provider === 'codex' && state?.inherited === true
    if (provider === 'codex' && Array.isArray(state?.receipts)) {
      for (const row of state.receipts) {
        if (row && isTicketId(row.id) && (row.uuid === null || isUuid(row.uuid)) && Number.isFinite(row.at) &&
            Number.isSafeInteger(row.start) && (row.createdAt === null || Number.isFinite(row.createdAt))) this.compact.set(row.id, row)
      }
    }
  }

  /** Save only IDs and positions, never the call or result. A cut read can still meet a historical lookup. */
  stateAt(next: number, cut: boolean): TicketReaderState | undefined {
    if (!this.compact.size && this.forkAt === undefined && !this.inherited) return
    const state: TicketReaderState = {}
    if (this.forkAt !== undefined) state.forkAt = this.forkAt
    if (this.inherited) state.inherited = true
    const cutoff = this.now() - PENDING_HOLD_MS
    for (const row of this.compact.values()) {
      if (row.start < next && (cut || row.at >= cutoff)) (state.receipts ??= []).push(row)
    }
    return state.receipts || state.inherited || state.forkAt !== undefined ? state : undefined
  }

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
    const created = [...this.created]
    // A confirmed write establishes ownership even if Linear never supplies a page.
    // A paired lookup already consumed the receipt. A competing call replaced it.
    if (this.nativeReceipts) {
      for (const receipt of this.compact.values()) {
        const creation = this.nativeReceipts.get(receipt)?.creation
        if (creation) created.push(creation)
      }
    }
    return { created, seen: [...this.seen] }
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
   * Where the next read must start: `end`, or the earliest call still waiting for its result
   * within PENDING_HOLD_MS. On a cut-short read (`more`), hold it whatever its age unless it is at `from`, where
   * holding it would read the same window again.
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
    if (this.provider === 'codex') {
      if (line.includes('"session_meta"') || (this.inherited && line.includes('"thread_id"'))) return true
      if (line.includes('"McpToolCall"') && (line.includes(CREATE_ISSUE) || line.includes(RETRIEVE_ENTITIES) || line.includes(FETCH_ISSUE))) return true
      if ((line.includes('"function_call"') || line.includes('"custom_tool_call"')) && CODEX_LINEAR_TOOL_MARK.test(line)) return true
    }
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
    if (!isRecord(payload)) return
    if (obj.type === 'session_meta' && this.nativeRef && typeof payload.id === 'string') {
      this.inherited = payload.id !== this.nativeRef && this.forkAt === undefined
      if (payload.id === this.nativeRef && (payload.parent_thread_id || payload.forked_from_id)) {
        const created = typeof payload.timestamp === 'string' ? Date.parse(payload.timestamp) : at
        if (Number.isFinite(created)) this.forkAt = created
      }
      return
    }
    if (this.inherited) {
      // An explicit local thread record ends an undated parent's replay.
      if (!this.nativeRef || payload.thread_id !== this.nativeRef) return
      this.inherited = false
    }
    if (this.forkAt !== undefined && at < this.forkAt) return
    if (obj.type === 'event_msg' && payload.type === 'item_completed') {
      if (this.nativeRef && payload.thread_id === this.nativeRef) this.completedLinearCall(payload.item, start, at)
      return
    }
    if (obj.type !== 'response_item' || (this.nativeRef && payload.thread_id && payload.thread_id !== this.nativeRef)) return
    // A second call using the same ID makes the first call's evidence ambiguous.
    if ((payload.type === 'function_call' || payload.type === 'custom_tool_call') &&
        typeof payload.call_id === 'string' && this.pending.delete(payload.call_id)) return
    if (payload.type === 'function_call') this.call(payload.call_id, payload.name, payload.arguments, start, at, payload.namespace)
    else if (payload.type === 'custom_tool_call' && payload.name === 'exec') this.execCall(payload.call_id, payload.input, start, at)
    else if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
      const call = typeof payload.call_id === 'string' ? this.pending.get(payload.call_id) : undefined
      const mismatched = call?.linear && ((call.script !== undefined) !== (payload.type === 'custom_tool_call_output') ||
        (call.script === undefined && !codexLinearNamespace(payload.namespace)) ||
        (typeof payload.name === 'string' && (call.script ? payload.name !== 'exec' : codexLinearTool(payload.name, payload.namespace ?? 'linear') !== call.linear)))
      this.result(payload.call_id, payload.output, at, this.nativeRef ?? null, mismatched || failedIssueResult(payload, call?.linear))
    }
  }

  /** Codex records the actual connector response separately from whatever an exec script printed. */
  private completedLinearCall(item: unknown, start: number, at: number): void {
    if (!isRecord(item) || item.type !== 'McpToolCall' || item.server !== 'codex_apps' ||
        (item.appName != null && item.appName !== 'Linear') || item.status !== 'completed' ||
        !str(item.id) || !Number.isFinite(at) || !isRecord(item.arguments)) return
    if (item.tool !== CREATE_ISSUE && item.tool !== RETRIEVE_ENTITIES && item.tool !== FETCH_ISSUE) return
    const tool = item.tool === FETCH_ISSUE ? 'retrieve' : codexLinearTool(item.tool)
    if (!tool || failedIssueResult(item, tool) || !isRecord(item.result) || item.result.isError !== false ||
        !isRecord(item.result.structuredContent)) return
    if (item.tool === FETCH_ISSUE) {
      const issue = fetchedIssue(item.arguments, item.result)
      if (issue) this.codexLinearResult({ start, native: true }, 'retrieve', issue, at)
      return
    }
    const input = tool === 'create' ? JSON.stringify(item.arguments) : undefined
    // Without a page, require an explicit write with a single structured issue and the requested title.
    const issue = item.result.structuredContent.issue
    const writeTitle = item.actionName === 'CreateIssue' && item.readOnlyHint === false &&
      isRecord(issue) && isUuid(issue.id) && isTicketId(issue.identifier) ? str(item.arguments.title) : null
    this.codexLinearResult({ start, input, native: true, writeTitle }, tool, item.result, at)
  }

  private call(id: unknown, name: unknown, args: unknown, start: number, at: number, namespace?: unknown): void {
    if (typeof id !== 'string' || !id || typeof name !== 'string') return
    const linear = this.provider === 'codex' ? codexLinearTool(name, namespace) : undefined
    if (linear) {
      const input = linear === 'create' && typeof args === 'string' ? args : undefined
      this.pending.set(id, { creates: linear === 'create', linear, input, start, at })
      return
    }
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
    if (typeof id !== 'string' || !id || typeof script !== 'string') return
    const linear = CODEX_LINEAR_TOOL_MARK.test(script) ? codexLinearExec(script) : undefined
    if (linear) {
      this.pending.set(id, { creates: linear === 'create', linear, script, start, at })
      return
    }
    if (!script.includes(LINEAR_TOOL_MARK)) return
    const bases = [...new Set((script.match(/[\w$]+/g) ?? []).map(baseName))]
    if (!bases.some(isLinearTool)) return
    this.pending.set(id, { creates: scriptCreates(script), script, start, at })
  }

  /**
   * `by`: the session whose line it is, which published any artifact it names. A line of another session than this
   * record's (see the constructor) is foreign: nothing in it was created here. `failed`: the result says the call
   * failed (Claude's is_error).
   */
  private result(id: unknown, content: unknown, at: number, by: string | null, failed = false): void {
    const foreign = this.nativeRef !== undefined && by !== this.nativeRef
    if (typeof id !== 'string') return
    const call = this.pending.get(id)
    if (!call) return
    this.pending.delete(id)
    // A routine is known as of its result line's time; a line without one (a copy of the request) cannot be placed.
    if (call.routine) {
      if (!failed && !Number.isNaN(at)) addRoutineResult(call.routine, resultTexts(content), at, this.routines)
      return
    }
    if (call.artifact) {
      if (!failed && !Number.isNaN(at)) addArtifactResult(call.artifact, resultTexts(content), at, by, this.artifacts)
      return
    }
    if (failed) return
    if (call.linear) {
      this.codexLinearResult(call, call.linear, content, at)
      return
    }
    for (const found of foundInResult(content)) {
      const creation = callCreated(call, found, at)
      if (!creation || foreign) this.seen.push(asFound(found, at))
      else if (found.ticket.url !== null) this.created.push(asFound(found, at))
    }
  }

  private codexLinearResult(call: Pick<PendingCall, 'start' | 'script' | 'input' | 'forwarded'> & { native?: true; writeTitle?: string | null },
    tool: CodexLinearTool, content: unknown, at: number): void {
    if (call.script && Array.isArray(content)) {
      const first = content[0]
      if (isRecord(first) && !failedIssueResult(first, tool) && typeof first.text === 'string' &&
          /^Script completed\r?\nWall time [^\r\n]+\r?\nOutput:\r?\n?$/.test(first.text)) content = content.slice(1)
    }
    const records = codexIssueRecords(content, tool, UNWRAP_DEPTH + 1)
    if (!records) return
    if (call.native && this.pending.size) {
      // Match both the operation and returned identities. A separate direct call still counts.
      const candidate = { records, used: false }
      for (const pending of this.pending.values()) {
        if (pending.script && pending.linear === tool) (pending.forwarded ??= []).push(candidate)
      }
    } else if (call.forwarded) {
      const copy = call.forwarded.find(c => !c.used && agreesWithText(c.records, records))
      if (copy) {
        copy.used = true
        return
      }
    }
    if (tool === 'create') {
      if (records.length !== 1) return
      const evidence = issueEvidence(records[0], tool)
      if (!evidence) return
      const { id, url, uuid, createdAt } = evidence
      const input = call.script ?? call.input
      if (input && (namesId(input, id) || (uuid && input.toLowerCase().includes(uuid)))) return
      if (!Number.isNaN(createdAt) && !Number.isNaN(at) && !createdNear(createdAt, at)) return
      if (call.native && !uuid) return
      if (url !== null) {
        const found = toFound(records[0], evidence, tool)
        if (found) this.created.push(asFound(found, at))
      } else if (uuid && !Number.isNaN(at)) {
        const prior = this.compact.get(id)
        // An unanswered call can rewind between the two receipts. Keep the first position
        // so replaying only the second cannot turn an ambiguous key into a match.
        const conflict = prior && at <= prior.at + PENDING_HOLD_MS
        const receipt = {
          id, uuid: conflict ? null : uuid, createdAt: Number.isFinite(createdAt) ? createdAt : null,
          start: conflict ? Math.min(prior.start, call.start) : call.start, at,
        }
        this.compact.set(id, receipt)
        const title = call.native && !conflict && str(records[0].title)
        if (title) {
          const found = call.writeTitle === title ? toFound(records[0], evidence, tool) : null
          this.nativeReceipts ??= new WeakMap()
          this.nativeReceipts.set(receipt, { title: cap(title, TICKET_TITLE_MAX), creation: found ? asFound(found, at) : undefined })
        }
      }
      return
    }

    const counts = new Map<string, number>()
    for (const record of records) {
      if (record.entityName !== 'Issue' && record.type !== 'Issue') continue
      const id = isTicketId(record.identifier) ? record.identifier : isTicketId(record.id) ? record.id : null
      const uuid = issueUuid(record)
      if (id) counts.set(id, (counts.get(id) ?? 0) + 1)
      if (uuid) counts.set(uuid, (counts.get(uuid) ?? 0) + 1)
    }
    for (const record of records) {
      const evidence = issueEvidence(record, tool)
      if (!evidence) continue
      const { id, url, uuid } = evidence
      if (counts.get(id) !== 1 || (uuid && counts.get(uuid) !== 1)) continue
      let receipt = this.compact.get(id)
      // A changed key needs explicit move evidence, not just a different identifier.
      if (!receipt && uuid && Array.isArray(record.previousIdentifiers)) {
        const prior = record.previousIdentifiers.flatMap(key => isTicketId(key) ? this.compact.get(key) ?? [] : [])
        if (prior.length === 1) receipt = prior[0]
      }
      // A competing UUID cannot claim a key for which this read has creation evidence.
      if (receipt && (!receipt.uuid || uuid !== receipt.uuid)) continue
      const createdAt = Number.isNaN(evidence.createdAt) ? receipt?.createdAt ?? NaN : evidence.createdAt
      const matched = receipt && url && at >= receipt.at && at <= receipt.at + PENDING_HOLD_MS &&
        (Number.isNaN(createdAt) || createdNear(createdAt, receipt.at)) ? receipt : undefined
      // A page with a UUID may be read before its creator or after the receipt expires.
      // Retain it as a read without letting the placeholder replace a real title.
      const sparse = call.native && uuid && url && !('title' in record)
      const title = sparse && (matched || !receipt || at > receipt.at + PENDING_HOLD_MS)
        ? (matched && this.nativeReceipts?.get(matched)?.title) ?? id : undefined
      const found = toFound(title ? { ...record, title } : record, evidence, tool)
      if (!found) continue
      if (!url) {
        if (uuid) this.seen.push({ ...asFound(found, at), onlyIfKnown: true })
        continue
      }
      const entry = matched ? asFound({ ...found, createdAt }, at, matched.at) : asFound(found, at)
      if (title) entry.fallbackTitle = true
      if (matched) {
        this.compact.delete(matched.id)
        this.created.push(entry)
      } else this.seen.push(entry)
    }
  }
}
