import { isRecord } from './guards'
import { capitalize } from './text'
import { acpEditPath, inputParts } from './toolTarget'
import type { PendingRequest } from './types'
import { visible } from './visibleText'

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
      /**
       * What it would do, a line each: what it acts on (the exact command or paths) first, then every other argument
       * by name, and what a grant covers. Every text is shown through visible().
       */
      details: DetailLine[]
      cwd: string | null
      reason: string | null
      /**
       * What "Allow for session" would grant, shown verbatim beside a short button (paths keep their case), or null
       * when a session grant is not offered.
       */
      sessionScope: string | null
      /** Only the live provider delivery that supplied this scope can receive a persistent approval. */
      always?: { scope: string; generation: string }
      /** The words on its accept and decline buttons: Allow and Deny (ALLOW_DENY), or the dot's Approve and Decline. */
      decisions: { accept: string; decline: string }
      /**
       * Why accepting cannot answer it from Orbit, said under its buttons, whose accept is then off; absent when it can.
       * A ChatGPT dot's confirmation that asks for more than a yes is answered in ChatGPT (declining still answers it).
       */
      acceptBlocked?: string
      declineDisabled?: boolean
    }
  | { kind: 'question'; questions: QuestionView[] }

/**
 * One line of what an approval would do: words (`label`, such as "Network access" or "Writes under", or an argument's
 * name), a literal command, path, pattern or value (`code`, shown exactly as code), or words introducing a literal. At
 * least one is set. `note` says, under the code, how much of a long value it shows.
 */
export interface DetailLine {
  label?: string
  code?: string
  note?: string
}

type Json = Record<string, unknown>

const asObject = (v: unknown): Json => (isRecord(v) ? v : {})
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

/** An agent CLI's approval buttons' words. */
const ALLOW_DENY = { accept: 'Allow once', decline: 'Deny' }

/** The most of one argument's value an approval card shows; past it, the card says how much the value holds. */
export const ARGUMENT_CHARS = 10_000

const count = (n: number) => n.toLocaleString('en-US')

/**
 * A value shown as code, cut to its first ARGUMENT_CHARS characters (code points) of the value itself, with a note saying
 * how many it holds. shownApproval escapes what is kept.
 */
function capped(text: string): Pick<DetailLine, 'code' | 'note'> {
  // UTF-16 length bounds the code points from above: most values end here without counting.
  if (text.length <= ARGUMENT_CHARS) return { code: text }
  let n = 0
  let end = 0
  for (const c of text) if (n++ < ARGUMENT_CHARS) end += c.length
  return n <= ARGUMENT_CHARS ? { code: text } : { code: text.slice(0, end), note: `First ${count(ARGUMENT_CHARS)} of ${count(n)} characters` }
}

/** A detail row's value as shown: text as is, a number or yes/no as written, anything else as its JSON (indented by `indent`). */
const shownValue = (v: unknown, indent?: number): string =>
  typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : (JSON.stringify(v, null, indent) ?? '')

/** One argument of a call: its name over its value, text as is (an empty one as ""), anything else as indented JSON. */
function argumentLine(name: string, value: unknown): DetailLine {
  return { label: name, ...capped(shownPath(shownValue(value, 2))) }
}

/** A Claude tool call: what it acts on (its command, path, URL or pattern), then every other argument by name. */
function claudeApproval(prompt: Json): PromptView {
  const tool = asString(prompt['tool_name']) ?? 'tool'
  const input = asObject(prompt['input'])
  const [target] = inputParts(input).targets
  return {
    kind: 'approval',
    title: tool,
    details: [
      ...(target ? [{ code: target[1] }] : []),
      ...Object.entries(input).filter(([k]) => k !== target?.[0]).map(([k, v]) => argumentLine(k, v)),
    ],
    cwd: null,
    reason: asString(prompt['description']),
    // The adapter stores the session rule's text (such as "Edit(//path)"); the card shows it verbatim.
    sessionScope: asString(prompt['sessionScope']),
    decisions: ALLOW_DENY,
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

/** Older Codex servers omit the list. When present, only send a decision the provider offered. */
export function codexCommandDecision(raw: unknown, decision: 'accept' | 'acceptForSession' | 'decline') {
  if (raw == null || (Array.isArray(raw) && raw.includes(decision))) return decision
  if (decision === 'decline' && Array.isArray(raw) && raw.includes('cancel')) return 'cancel'
}

function codexApproval(prompt: Json): PromptView {
  const method = asString(prompt['method'])
  const params = asObject(prompt['params'])
  if (method === 'item/fileChange/requestApproval') {
    // Each file, an add or delete by its kind and a move with where it goes, then its diff, when the adapter kept them;
    // else (an older stored request) its path alone.
    const changes = Array.isArray(prompt['changes']) ? (prompt['changes'] as unknown[]).map(asObject) : null
    const files: DetailLine[] = changes
      ? changes.flatMap((c) => {
          const kind = asObject(c['kind'])
          const type = asString(kind['type'])
          const moveTo = asString(kind['move_path'])
          const diff = asString(c['diff'])
          return [
            { code: shownPath(asString(c['path']) ?? '') },
            ...(type && type !== 'update' ? [argumentLine('kind', type)] : []),
            ...(moveTo ? [argumentLine('move_path', moveTo)] : []),
            ...(diff ? [argumentLine('diff', diff)] : []),
          ]
        })
      : (Array.isArray(prompt['paths']) ? (prompt['paths'] as unknown[]) : []).filter((p): p is string => typeof p === 'string').map((p) => ({ code: shownPath(p) }))
    const grantRoot = asString(params['grantRoot'])
    return {
      kind: 'approval',
      title: 'Change files',
      // A grantRoot widens the approval to every write under it, so it is always shown.
      details: [...files, ...(grantRoot ? [{ label: 'Writes under', code: grantRoot }] : [])],
      cwd: null,
      reason: asString(params['reason']),
      sessionScope: grantRoot ? `Writes under ${grantRoot}` : 'These file changes',
      decisions: ALLOW_DENY,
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
      decisions: { accept: 'Allow for this turn', decline: 'Deny' },
    }
  }
  const command = asString(params['command'])
  const network = asObject(params['networkApprovalContext'])
  const host = asString(network['host'])
  const protocol = asString(network['protocol'])
  const available = params['availableDecisions']
  const permissions = permissionSummary(params['additionalPermissions'])
  return {
    kind: 'approval',
    title: host ? 'Allow network access' : params['kind'] === 'writeStdin' ? 'Send command input' : 'Run a command',
    details: [
      ...(command ? [{ code: command }] : []),
      ...(host ? [{ label: 'Network access', code: protocol ? `${protocol} ${host}` : host }] : []),
      ...permissions,
    ],
    cwd: asString(params['cwd']),
    reason: asString(params['reason']),
    // Probed against the app-server (docs/feasibility.md, Approvals): acceptForSession allows this exact command
    // string again for the thread, and any other command still asks. So the scope is the command itself.
    sessionScope: codexCommandDecision(available, 'acceptForSession')
      ? host ?? command ?? 'This command'
      : null,
    decisions: ALLOW_DENY,
    ...(codexCommandDecision(available, 'accept') ? {} : { acceptBlocked: 'Codex did not offer a one-time approval' }),
    ...(codexCommandDecision(available, 'decline') ? {} : { declineDisabled: true }),
  }
}

function connectorApproval(raw: unknown): PromptView {
  const view = asObject(raw)
  const connector = asString(view['connector'])
  const tool = asString(view['tool'])
  const details: DetailLine[] = tool ? [{ label: 'Tool', code: tool }] : []
  if (Array.isArray(view['details'])) for (const raw of view['details']) {
    const row = asObject(raw)
    const label = asString(row['label'])
    const code = asString(row['code'])
    if (label) details.push(code ? { label, code } : { label })
  }
  return {
    kind: 'approval',
    title: connector === 'Computer Use' ? 'Computer Use' : connector ? `Allow ${connector} to run a tool` : 'Allow a connector action',
    details,
    cwd: null,
    reason: asString(view['message']),
    sessionScope: asString(view['sessionScope']),
    decisions: ALLOW_DENY,
  }
}

/**
 * The ACP server request that asks the client to approve a tool call; a Gemini approval is stored as
 * `{ method, params }`, params as the Antigravity CLI sent them.
 */
export const GEMINI_PERMISSION_METHOD = 'session/request_permission'

/** Each choice must map to one unambiguous ACP id, also when a prompt comes from the store. */
export function geminiOption(raw: unknown, kind: 'allow_once' | 'allow_always' | 'reject_once') {
  if (!Array.isArray(raw)) return
  const matches = raw.filter(isRecord).filter(o => o.kind === kind)
  const option = matches[0]
  if (matches.length !== 1 || !option || typeof option.optionId !== 'string' || !option.optionId.trim() ||
      raw.some(o => o !== option && isRecord(o) && o.optionId === option.optionId)) return
  return { optionId: option.optionId, name: asString(option.name) }
}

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
 * its own working folder), else the tool's title. Then each file and what its diff does, else the paths it names. ACP distinguishes one-time and persistent grants.
 */
function geminiApproval(prompt: Json): PromptView {
  const params = asObject(prompt['params'])
  const call = asObject(params['toolCall'])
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
  // Then every argument not already on the card (the command, a path, the summary shown as the reason) by name.
  const reason = asString(input['toolSummary'])
  const shown = new Set([...details.flatMap((d) => (d.code === undefined ? [] : [d.code])), ...(reason ? [reason] : [])])
  for (const [k, v] of Object.entries(input)) if (!(typeof v === 'string' && shown.has(v))) details.push(argumentLine(k, v))
  return {
    kind: 'approval',
    title: command && title === command ? 'Run a command' : title,
    details,
    cwd: null,
    reason,
    ...(!geminiOption(params.options, 'allow_once')
      ? { acceptBlocked: 'No one-time approval offered' } : {}),
    sessionScope: null,
    decisions: ALLOW_DENY,
  }
}

/** What a dot confirmation's card says when it replaced the one Chad answered: that one was not sent. */
export const DOT_CONFIRMATION_CHANGED = 'This confirmation changed; look at it again'

/**
 * A ChatGPT dot's confirmation, stored as `{ dot: { title?, message, details, fingerprint, acceptContent?, changed? } }`:
 * its title (else "Confirm"), its message, then each detail row's label over its exact value, answered Approve or
 * Decline, never for the session. `fingerprint` is ChatGPT's version of it, which its answer carries. `acceptContent`
 * is present only when a plain yes answers it; without it, Approve is off and the card says to answer it in ChatGPT
 * (acceptBlocked). `changed` marks the request that replaced one Chad answered while it changed, so the card says why
 * it is back (DOT_CONFIRMATION_CHANGED). A shape this does not recognise is shown raw rather than hidden behind an
 * Approve button.
 */
function dotApproval(raw: unknown): PromptView {
  const dot = asObject(raw)
  const details: DetailLine[] = []
  const message = asString(dot['message'])
  if (message) details.push({ label: message })
  if (Array.isArray(dot['details'])) {
    for (const row of dot['details'].map(asObject)) {
      const label = asString(row['label'])
      const value = 'value' in row ? shownValue(row['value']) : ''
      if (label || value) details.push({ ...(label ? { label } : {}), ...(value ? { code: value } : {}) })
    }
  }
  if (details.length === 0) details.push({ code: JSON.stringify(raw) ?? String(raw) })
  return {
    kind: 'approval',
    title: asString(dot['title']) ?? 'Confirm',
    details,
    cwd: null,
    reason: dot['changed'] === true ? DOT_CONFIRMATION_CHANGED : null,
    sessionScope: null,
    decisions: { accept: 'Approve', decline: 'Decline' },
    ...(isRecord(dot['acceptContent']) ? {} : { acceptBlocked: 'Answer this one in ChatGPT' }),
  }
}

const shownLine = (d: DetailLine): DetailLine => ({
  ...d,
  ...(d.label === undefined ? {} : { label: visible(d.label) }),
  ...(d.code === undefined ? {} : { code: visible(d.code) }),
})

/** An approval as the card shows it: every text the agent wrote through visible(), so none hides or reorders what shows. */
function shownApproval(view: Extract<PromptView, { kind: 'approval' }>): PromptView {
  const text = (s: string | null) => (s === null ? null : visible(s))
  return {
    ...view,
    title: visible(view.title),
    details: view.details.map(shownLine),
    cwd: text(view.cwd),
    reason: text(view.reason),
    sessionScope: text(view.sessionScope),
    ...(view.always ? { always: { ...view.always, scope: visible(view.always.scope) } } : {}),
  }
}

/** Turns a stored pending prompt (dot, Claude, Codex or Gemini shape) into what the card renders. */
export function describePending(pending: Pick<PendingRequest, 'kind' | 'prompt'>): PromptView {
  const view = describeRaw(pending)
  return view.kind === 'approval' ? shownApproval(view) : view
}

function describeRaw(pending: Pick<PendingRequest, 'kind' | 'prompt'>): PromptView {
  const prompt = asObject(pending.prompt)
  const view = describePrompt(pending.kind, prompt)
  const grant = asObject(prompt.always)
  if (view.kind === 'approval' && typeof grant.scope === 'string' && grant.scope &&
      typeof grant.generation === 'string' && grant.generation) {
    view.always = { scope: grant.scope, generation: grant.generation }
  }
  return view
}

function describePrompt(kind: PendingRequest['kind'], prompt: Json): PromptView {
  if ('connector' in prompt) return connectorApproval(prompt['connector'])
  // The dot's confirmations first: they are approvals whatever else the prompt carries.
  if ('dot' in prompt) return dotApproval(prompt['dot'])
  // Gemini asks only for approvals; checked first, since Codex prompts carry a method too.
  if (prompt['method'] === GEMINI_PERMISSION_METHOD) return geminiApproval(prompt)
  const isCodex = typeof prompt['method'] === 'string'
  if (kind === 'question') {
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
