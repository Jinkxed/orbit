import { posix } from 'node:path'
import type { OutsideApproval, OutsideApprovalAnswer } from '../../shared/outsideApproval'
import { isRecord } from '../../shared/guards'
import { homeRelative } from '../../shared/outside'
import { plural } from '../../shared/text'
import { TOOL_TARGET_KEYS } from '../../shared/toolTarget'
import { type HookProvider, isHookProvider } from '../../shared/approvalHook'

/** The most a forwarder may send: a request bigger than this is dropped and the app's own prompt decides. */
export const MAX_REQUEST_BYTES = 1_000_000
/** Each part of the input the box shows before it says the rest is cut (the whole part is one Show full input away). */
const PREVIEW_CHARS = 2000
/** The most of a request's input the box can show in full; past this, Orbit can only deny (answer it in the app). */
export const MAX_FULL_CHARS = 200_000
/** Always allow is offered for at most this many suggestions, each with at most this many rules, in this many characters. */
const MAX_SUGGESTIONS = 3
const MAX_RULES = 5
const MAX_GRANT_CHARS = 300

/** Claude tools whose PermissionRequest is really a question or a plan for Chad: their own dialog answers them. */
const PASS_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode'])

/** A provider session id as Orbit accepts one from outside (a forwarded request, an orbit:// link). */
export const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/

/** A permission update entry as Claude suggests it, passed back unchanged for Always allow. */
export type PermissionSuggestion = Record<string, unknown>

/** One request from Orbit's forwarder, checked. */
export interface ForwardedRequest {
  provider: HookProvider
  /** Seconds the forwarder waits for an answer. */
  wait: number
  sessionId: string
  transcriptPath: string | null
  cwd: string | null
  tool: string
  input: Record<string, unknown>
  /**
   * Claude's suggested permission updates that Always allow applies, all of them, and only when the box can spell
   * every one out exactly; empty otherwise (no Always allow then).
   */
  suggestions: PermissionSuggestion[]
}

/**
 * The forwarder's one line: `{"orbit":1,"provider":"claude"|"codex","wait":<s>,"request":<the hook's stdin>}`. Null
 * when it is not that shape, is not a PermissionRequest, or names no session; the request is then not shown. `home`
 * is the user's home folder: a grant of it (or of /) is never offered as Always allow.
 */
export function parseForwarded(line: string, home: string): ForwardedRequest | null {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(raw) || raw['orbit'] !== 1 || raw['event'] !== undefined) return null
  const provider = raw['provider']
  const wait = raw['wait']
  const req = raw['request']
  if (!isHookProvider(provider) || typeof wait !== 'number' || !(wait > 0) || !isRecord(req)) return null
  if (req['hook_event_name'] !== 'PermissionRequest') return null
  const sessionId = req['session_id']
  const tool = req['tool_name']
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || typeof tool !== 'string' || !tool) return null
  const transcript = req['transcript_path']
  const cwd = req['cwd']
  return {
    provider,
    wait,
    sessionId,
    transcriptPath: typeof transcript === 'string' && transcript.startsWith('/') && transcript.endsWith('.jsonl') ? transcript : null,
    cwd: typeof cwd === 'string' && cwd ? cwd : null,
    tool,
    input: isRecord(req['tool_input']) ? req['tool_input'] : {},
    suggestions: provider === 'claude' ? alwaysSuggestions(req['permission_suggestions'], home) : [],
  }
}

/** A Notification the forwarder sent: a Claude session waiting on Chad, by its session id and transcript. */
export interface ForwardedNotify {
  sessionId: string
  transcriptPath: string
}

/**
 * The forwarder's notify line: `{"orbit":1,"provider":"claude","event":"notify","request":<the hook's stdin>}`. Null
 * when it is not that shape or names no plain session id and absolute transcript path.
 */
export function parseNotify(line: string): ForwardedNotify | null {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(raw) || raw['orbit'] !== 1 || raw['event'] !== 'notify' || raw['provider'] !== 'claude' || !isRecord(raw['request'])) return null
  const req = raw['request']
  const sessionId = req['session_id']
  const transcript = req['transcript_path']
  if (req['hook_event_name'] !== 'Notification' || typeof sessionId !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(sessionId)) return null
  if (typeof transcript !== 'string' || !transcript.startsWith('/') || /[\u0000-\u001f]/.test(transcript)) return null
  return { sessionId, transcriptPath: transcript }
}

/** Whether Orbit leaves this request to the app at once: a question or plan Claude asks through its own dialog. */
export const passesThrough = (r: ForwardedRequest): boolean => r.provider === 'claude' && PASS_TOOLS.has(r.tool)

/** Where a grant may go. userSettings (every project) is left out on purpose: that grant is made in Claude itself. */
const DESTINATION: Record<string, string> = {
  session: 'for this session',
  localSettings: 'in this project (local settings)',
  projectSettings: 'in this project',
}

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string')

/**
 * A folder too broad, or too unclear, to grant from a box: anything not absolute once a leading ~ is expanded, any
 * path with `.` or `..` segments or that normalizing would change (`//`, `/a//b`), the filesystem root, the home folder
 * and every folder above it.
 */
export function tooBroad(dir: string, home: string): boolean {
  if (dir.split('/').some((seg) => seg === '.' || seg === '..')) return true
  const expanded = dir === '~' || dir.startsWith('~/') ? `${home}${dir.slice(1)}` : dir
  if (!expanded.startsWith('/') || posix.normalize(expanded) !== expanded) return true
  const path = expanded.length > 1 ? expanded.replace(/\/+$/, '') : expanded
  const homeDir = posix.normalize(home).replace(/\/+$/, '')
  return path === '/' || path === '' || path === homeDir || homeDir.startsWith(`${path}/`)
}

/** A suggestion Always allow may apply: allow rules, a permission mode, or folders, each with a known destination. */
function fits(s: unknown, home: string): s is PermissionSuggestion {
  if (!isRecord(s) || typeof s['destination'] !== 'string' || !Object.hasOwn(DESTINATION, s['destination'])) return false
  if (s['type'] === 'addRules') {
    const rules = s['rules']
    return (
      s['behavior'] === 'allow' &&
      Array.isArray(rules) &&
      rules.length > 0 &&
      rules.length <= MAX_RULES &&
      rules.every((r) => isRecord(r) && typeof r['toolName'] === 'string' && r['toolName'] !== '' && (r['ruleContent'] === undefined || typeof r['ruleContent'] === 'string'))
    )
  }
  if (s['type'] === 'setMode') return typeof s['mode'] === 'string' && s['mode'] !== 'bypassPermissions'
  if (s['type'] === 'addDirectories') {
    const dirs = s['directories']
    return strings(dirs) && dirs.length > 0 && dirs.length <= MAX_RULES && dirs.every((d) => d !== '' && !tooBroad(d, home))
  }
  return false
}

/**
 * The suggestions Always allow applies: every one of them, and only when each fits, there are few enough, and the
 * whole grant reads exactly as Claude would apply it (nothing cut, nothing changed to make it safe to show).
 * Otherwise none, and Always allow is not offered.
 */
function alwaysSuggestions(raw: unknown, home: string): PermissionSuggestion[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SUGGESTIONS || !raw.every((s) => fits(s, home))) return []
  const text = grantText(raw as PermissionSuggestion[])
  return text.length <= MAX_GRANT_CHARS && visible(text) === text && !/[\n\t]/.test(text) ? (raw as PermissionSuggestion[]) : []
}

/** What one suggestion grants, in words: "Bash(npm test) in this project", "Mode acceptEdits for this session". */
function grant(s: PermissionSuggestion): string {
  const where = DESTINATION[s['destination'] as string]!
  if (s['type'] === 'addRules') {
    const rules = (s['rules'] as Record<string, unknown>[]).map((r) => (typeof r['ruleContent'] === 'string' && r['ruleContent'] ? `${r['toolName']}(${r['ruleContent']})` : String(r['toolName'])))
    return `${rules.join(', ')} ${where}`
  }
  if (s['type'] === 'setMode') return `Mode ${s['mode'] as string} ${where}`
  return `Folders ${(s['directories'] as string[]).join(', ')} ${where}`
}

const grantText = (suggestions: PermissionSuggestion[]): string => suggestions.map(grant).join('; ')

/**
 * Characters that show nothing, or change how the rest shows: every control and format character (direction marks,
 * zero-width characters, astral tag characters), line and paragraph separators, and the Hangul fillers that render
 * blank. Newline and tab are kept as they are.
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0]/gu

/**
 * Untrusted text shown exactly as it would run: every character kept, except that invisible ones are written out as
 * \u{…} so none can hide or reorder what is shown. Rendered as text, never as markup.
 */
export function visible(text: string): string {
  return text.replace(INVISIBLE, (c) => (c === '\n' || c === '\t' ? c : `\\u{${c.codePointAt(0)!.toString(16)}}`))
}

/** The call's description when it is shown as the reason: a non-blank string. */
const reasonOf = (input: Record<string, unknown>): string | null => {
  const d = input['description']
  return typeof d === 'string' && d.trim() ? d : null
}

/**
 * Every part of a tool call's input the box shows: what it acts on (its command, paths or URL), then every other
 * argument as JSON. Nothing is left out: a description is left out of the JSON only when it shows as the reason.
 */
function inputParts(input: Record<string, unknown>): string[] {
  const command = input['command']
  const parts: string[] = []
  const used = new Set<string>(reasonOf(input) === null ? [] : ['description'])
  // An empty command is not a command: it stays in the raw arguments below rather than showing as a blank line.
  if (Array.isArray(command) && command.length > 0 && strings(command)) {
    parts.push(command.join(' '))
    used.add('command')
  }
  for (const k of TOOL_TARGET_KEYS) {
    const v = input[k]
    if (!used.has(k) && typeof v === 'string' && v !== '') {
      parts.push(v)
      used.add(k)
    }
  }
  const rest = Object.fromEntries(Object.entries(input).filter(([k]) => !used.has(k)))
  if (Object.keys(rest).length > 0) parts.push(JSON.stringify(rest, null, 2))
  return parts.map(visible)
}

/** The request as the box shows it (the caller adds id and times), and the whole input when the preview cuts it. */
export function describeRequest(r: ForwardedRequest, home: string): { view: Omit<OutsideApproval, 'id' | 'at' | 'expiresAt'>; full: string | null } {
  const reasonText = reasonOf(r.input)
  const parts = inputParts(r.input)
  const all = reasonText === null ? parts : [...parts, visible(reasonText)]
  // Each part's code points, counted once: the preview, what it cuts, and the whole input's length come from these.
  const chars = all.map((p) => Array.from(p))
  const cutChars = chars.reduce((n, c) => n + Math.max(0, c.length - PREVIEW_CHARS), 0)
  const fullChars = chars.reduce((n, c) => n + c.length, 0) + 2 * (chars.length - 1)
  const full = cutChars > 0 && fullChars <= MAX_FULL_CHARS ? all.join('\n\n') : null
  const previews = chars.map((c, i) => (c.length > PREVIEW_CHARS ? c.slice(0, PREVIEW_CHARS).join('') : all[i]!))
  const more = plural(cutChars, 'more character', 'more characters')
  return {
    view: {
      provider: r.provider,
      sessionId: r.sessionId,
      tool: visible(r.tool),
      details: previews.slice(0, parts.length),
      reason: reasonText === null ? null : previews[parts.length]!,
      cwd: r.cwd ? visible(homeRelative(r.cwd, home)) : null,
      always: r.suggestions.length > 0 ? grantText(r.suggestions) : null,
      cut: cutChars === 0 ? null : full === null ? `Input too long to show in full (${more})` : `Input truncated, ${more}`,
      expandable: full !== null,
    },
    full,
  }
}

/** Denials carry this short message back to the agent. */
export const DENY_MESSAGE = 'Denied from Orbit'

/**
 * The hook's stdout for an answer, in the provider's exact shape. Always allow carries Claude's suggested permission
 * updates; for Codex, which has no such grant, it is never offered and is sent as a plain allow.
 */
export function decisionOutput(r: ForwardedRequest, answer: OutsideApprovalAnswer): string {
  const decision =
    answer === 'deny'
      ? { behavior: 'deny', message: DENY_MESSAGE }
      : answer === 'always' && r.provider === 'claude' && r.suggestions.length > 0
        ? { behavior: 'allow', updatedPermissions: r.suggestions }
        : { behavior: 'allow' }
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } })
}
