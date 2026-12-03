import { capitalize } from './text'
import { acpEditPath, firstTargetString } from './toolTarget'
import type { PendingRequest } from './types'

export interface QuestionView {
  /** The key the answer is submitted under: the question text for Claude, the question id for Codex. */
  key: string
  header: string
  text: string
  options: { label: string; description: string }[]
  multiSelect: boolean
  /** A typed answer is accepted: the only way to answer when there are no options, else an "Other" beside them. */
  freeText: boolean
  /** The typed answer is masked as it is entered. */
  secret: boolean
}

export type PromptView =
  | {
      kind: 'approval'
      /** What is being approved, for example "Run a command" or "Write". */
      title: string
      /** What it would do, a line each: the exact command or paths, and what a grant covers. */
      details: DetailLine[]
      cwd: string | null
      reason: string | null
      /**
       * What "Allow for session" would grant, shown verbatim beside a short button (paths keep their case), or null
       * when a session grant is not offered.
       */
      sessionScope: string | null
    }
  | { kind: 'question'; questions: QuestionView[] }

/**
 * One line of what an approval would do: words (`label`, such as "Network access" or "Writes under"), a literal
 * command, path or pattern (`code`, shown exactly as code), or words introducing a literal. At least one is set.
 */
export interface DetailLine {
  label?: string
  code?: string
}

type Json = Record<string, unknown>

const asObject = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {})
const asString = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

function options(raw: unknown): QuestionView['options'] {
  if (!Array.isArray(raw)) return []
  return raw.map((o) => {
    const opt = asObject(o)
    return { label: asString(opt['label']) ?? '', description: asString(opt['description']) ?? '' }
  })
}

function questions(
  raw: unknown,
  keyOf: (q: Json) => string | null,
  allowsOther: (q: Json) => boolean,
): QuestionView[] {
  if (!Array.isArray(raw)) return []
  const out: QuestionView[] = []
  for (const item of raw) {
    const q = asObject(item)
    const key = keyOf(q)
    if (key === null) continue
    const opts = options(q['options'])
    out.push({
      key,
      header: asString(q['header']) ?? '',
      text: asString(q['question']) ?? key,
      options: opts,
      multiSelect: q['multiSelect'] === true,
      freeText: opts.length === 0 || allowsOther(q),
      secret: q['isSecret'] === true,
    })
  }
  return out
}

function claudeApproval(prompt: Json): PromptView {
  const tool = asString(prompt['tool_name']) ?? 'tool'
  const target = firstTargetString(asObject(prompt['input']))
  return {
    kind: 'approval',
    title: tool,
    details: target ? [{ code: target }] : [],
    cwd: null,
    reason: asString(prompt['description']),
    // The adapter stores the session rule's text (such as "Edit(//path)"); the card shows it verbatim.
    sessionScope: asString(prompt['sessionScope']),
  }
}

/**
 * A requested path as shown: an empty one (which may mean the working folder) reads as a literal "" rather than
 * vanishing, so every path a request names is on screen before Allow.
 */
const shownPath = (p: string): string => (p === '' ? '""' : p)

/** A readable list of what a Codex permissions request would grant. Never empty for a non-empty request. */
function permissionSummary(raw: unknown): DetailLine[] {
  const perms = asObject(raw)
  const out: DetailLine[] = []
  if (asObject(perms['network'])['enabled'] === true) out.push({ label: 'Network access' })
  const fs = asObject(perms['fileSystem'])
  for (const mode of ['read', 'write'] as const) {
    const paths = fs[mode]
    if (Array.isArray(paths)) for (const p of paths) if (typeof p === 'string') out.push({ label: capitalize(mode), code: shownPath(p) })
  }
  if (Array.isArray(fs['entries'])) {
    for (const entry of fs['entries']) {
      const e = asObject(entry)
      const target = asObject(e['path'])
      const where = asString(target['path']) ?? asString(target['pattern']) ?? JSON.stringify(target['value'] ?? target)
      out.push({ label: capitalize(asString(e['access']) ?? 'access'), code: where })
    }
  }
  // Anything this does not recognise is shown raw rather than hidden behind an Allow button.
  if (out.length === 0 && Object.keys(perms).length > 0) out.push({ code: JSON.stringify(perms) })
  return out
}

function codexApproval(prompt: Json): PromptView {
  const method = asString(prompt['method'])
  const params = asObject(prompt['params'])
  if (method === 'item/fileChange/requestApproval') {
    const paths = Array.isArray(prompt['paths']) ? (prompt['paths'] as unknown[]).filter((p): p is string => typeof p === 'string').map(shownPath) : []
    const grantRoot = asString(params['grantRoot'])
    return {
      kind: 'approval',
      title: 'Change files',
      // A grantRoot widens the approval to every write under it, so it is always shown.
      details: [...paths.map((code) => ({ code })), ...(grantRoot ? [{ label: 'Writes under', code: grantRoot }] : [])],
      cwd: null,
      reason: asString(params['reason']),
      sessionScope: grantRoot ? `Writes under ${grantRoot}` : 'These file changes',
    }
  }
  if (method === 'item/permissions/requestApproval') {
    return {
      kind: 'approval',
      title: 'Extra permissions',
      details: permissionSummary(params['permissions']),
      cwd: asString(params['cwd']),
      reason: asString(params['reason']),
      sessionScope: 'These permissions',
    }
  }
  const command = asString(params['command'])
  return {
    kind: 'approval',
    title: 'Run a command',
    details: command ? [{ code: command }] : [],
    cwd: asString(params['cwd']),
    reason: asString(params['reason']),
    // Probed against the app-server (docs/feasibility.md, Approvals): acceptForSession allows this exact command
    // string again for the thread, and any other command still asks. So the scope is the command itself.
    sessionScope: command ?? 'This command',
  }
}

/**
 * The ACP server request that asks the client to approve a tool call; a Gemini approval is stored as
 * `{ method, params }`, params as the Antigravity CLI sent them.
 */
export const GEMINI_PERMISSION_METHOD = 'session/request_permission'

/** How many lines a diff side holds (a final newline ends the last line rather than starting another). */
function lineCount(text: string): number {
  if (text === '') return 0
  let n = 1
  for (let i = text.indexOf('\n'); i !== -1 && i < text.length - 1; i = text.indexOf('\n', i + 1)) n++
  return n
}

/** What an ACP diff would do to its file, in words: a new file's size, or how many lines it replaces with how many. */
function diffSummary(diff: Json): string | null {
  const newText = typeof diff['newText'] === 'string' ? diff['newText'] : null
  if (newText === null) return null
  const oldText = typeof diff['oldText'] === 'string' ? diff['oldText'] : null
  const lines = (n: number) => `${n} ${n === 1 ? 'line' : 'lines'}`
  return oldText === null ? `Writes ${lines(lineCount(newText))}` : `Replaces ${lines(lineCount(oldText))} with ${lines(lineCount(newText))}`
}

/**
 * A Gemini approval (an ACP `session/request_permission`): "Run a command" and the exact command for a command (whose
 * title is that command), "Write" or "Edit" and the absolute file for an edit (agy's title for one is a path relative to
 * its own working folder), else the tool's title. Then each file and what its diff does, else the paths it names. agy
 * offers allow-once and reject-once only, so no session grant is ever offered.
 */
function geminiApproval(prompt: Json): PromptView {
  const call = asObject(asObject(prompt['params'])['toolCall'])
  const input = asObject(call['rawInput'])
  const editPath = acpEditPath(call)
  const title = editPath
    ? `${call['name'] === 'write_file' ? 'Write' : 'Edit'} ${editPath}`
    : (asString(call['title']) ?? asString(call['name']) ?? 'Tool')
  const details: DetailLine[] = []
  const command = call['kind'] === 'execute' ? asString(input['CommandLine']) : null
  if (command) details.push({ code: command })
  const diffs = (Array.isArray(call['content']) ? (call['content'] as unknown[]) : []).map(asObject).filter((c) => c['type'] === 'diff')
  for (const diff of diffs) {
    const path = asString(diff['path'])
    if (path) details.push({ code: path })
    const summary = diffSummary(diff)
    if (summary) details.push({ label: summary })
  }
  if (!command && !diffs.length && Array.isArray(call['locations'])) {
    for (const loc of call['locations'] as unknown[]) {
      const path = asString(asObject(loc)['path'])
      if (path) details.push({ code: path })
    }
  }
  return {
    kind: 'approval',
    title: command && title === command ? 'Run a command' : title,
    details,
    cwd: null,
    reason: asString(input['toolSummary']),
    sessionScope: null,
  }
}

/** Turns a stored pending prompt (Claude, Codex or Gemini shape) into what the card renders. */
export function describePending(pending: Pick<PendingRequest, 'kind' | 'prompt'>): PromptView {
  const prompt = asObject(pending.prompt)
  // Gemini asks only for approvals; checked first, since Codex prompts carry a method too.
  if (prompt['method'] === GEMINI_PERMISSION_METHOD) return geminiApproval(prompt)
  const isCodex = typeof prompt['method'] === 'string'
  if (pending.kind === 'question') {
    // Codex says per question whether "Other" is allowed (options may also be null); Claude's AskUserQuestion
    // always accepts a typed "Other" answer in place of an option.
    return isCodex
      ? {
          kind: 'question',
          questions: questions(asObject(prompt['params'])['questions'], (q) => asString(q['id']), (q) => q['isOther'] === true),
        }
      : {
          kind: 'question',
          questions: questions(asObject(prompt['input'])['questions'], (q) => asString(q['question']), () => true),
        }
  }
  return isCodex ? codexApproval(prompt) : claudeApproval(prompt)
}
