import { textWithoutFileLines, withImages } from '../../../shared/attachments'
import { withoutOrbitContext } from '../../../shared/orbitContext'
import { readSteps, type TaskCall } from '../../../shared/taskList'
import { addShellItems, addToolCall, imageFromDataUrl, withFiles, type ParsedThread, type ThreadItem, type ThreadToolCall } from '../../../shared/thread'
import { firstTargetString, TOOL_TARGET_KEYS } from '../../../shared/toolTarget'
import { unwrapDelegation } from '../../providers/codex/delegation'
import { withoutMemoryCitation } from '../../providers/codex/memoryCitation'
import { resultTexts } from '../../tickets/parse'
import { isoAt, itemId, oneLine, parseJsonObject, TOOL_SUMMARY_MAX, type IncrementalThreadParser, type ThreadParser } from './tail'

/**
 * User items Codex writes itself into the conversation (the environment, AGENTS.md and permission instructions, the
 * note it leaves when a turn is aborted); none is a message Chad typed.
 */
const INJECTED_PREFIXES = ['<environment_context', '<user_instructions', '<permissions instructions', '<turn_aborted', '# AGENTS.md instructions']

/** Keys that name what a tool call acts on: its shell command first, then the keys Claude's tools use. */
const CALL_TARGET_KEYS = ['command', 'cmd', ...TOOL_TARGET_KEYS]

/**
 * Input keys that name what a Codex tool call acts on: the call's own targets, then a code tool's title and code (the
 * Codex app's `js` tool, when its script calls no tool).
 */
const CODEX_TARGET_KEYS = [...CALL_TARGET_KEYS, 'title', 'code']

/** The file a patch first adds, updates or deletes. */
const PATCH_FILE_RE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/m

interface RolloutLine {
  type?: unknown
  timestamp?: unknown
  payload?: {
    turn_id?: unknown
    type?: unknown
    id?: unknown
    call_id?: unknown
    role?: unknown
    phase?: unknown
    content?: unknown
    name?: unknown
    arguments?: unknown
    input?: unknown
    output?: unknown
    /** A local shell call's: its command. (A web search call's is read by webSearchTarget.) */
    action?: { command?: unknown }
  }
}

/** What a Codex web search looked up: its query (or queries), else the page it opened or searched in; null when none. */
export function webSearchTarget(action: unknown): string | null {
  const queries = (action as { queries?: unknown } | null)?.queries
  const named = Array.isArray(queries) ? queries.filter((q): q is string => typeof q === 'string' && q !== '') : []
  return firstTargetString(action, ['query']) ?? (named.length > 0 ? named.join(', ') : null) ?? firstTargetString(action, ['url'])
}

/** The text parts of a message's content, joined. */
const messageText = (content: unknown): string =>
  (Array.isArray(content) ? (content as { type?: unknown; text?: unknown }[]) : [])
    .filter((c) => (c.type === 'input_text' || c.type === 'output_text' || c.type === 'text') && typeof c.text === 'string')
    .map((c) => c.text as string)
    .join('\n')
    .trim()

/** The text parts Codex records around an attached image: `<image name=[Image #1] path="…">` before it, `</image>` after. */
const IMAGE_OPEN = /^<image\b[^>]*>$/
const IMAGE_CLOSE = '</image>'

/**
 * A user message's words and the names of the files it carried (textWithoutFileLines): its text parts but the wrappers
 * Codex put around an attached image. A part that only looks like one, with no image beside it, is Chad's text.
 */
function userText(content: unknown): { text: string; files: string[] } {
  const parts = Array.isArray(content) ? (content as { type?: unknown; text?: unknown }[]) : []
  const isImage = (i: number) => parts[i]?.type === 'input_image'
  const texts = parts.flatMap((c, i) => {
    if ((c.type !== 'input_text' && c.type !== 'text') || typeof c.text !== 'string') return []
    const t = c.text.trim()
    return (IMAGE_OPEN.test(t) && isImage(i + 1)) || (t === IMAGE_CLOSE && isImage(i - 1)) ? [] : [c.text]
  })
  return textWithoutFileLines(texts)
}

/** The images attached to a message (`input_image` parts holding a data URL) that the thread can show. */
const messageImages = (content: unknown): string[] =>
  (Array.isArray(content) ? (content as { type?: unknown; image_url?: unknown }[]) : []).flatMap((c) => {
    const url = c.type === 'input_image' ? imageFromDataUrl(c.image_url) : null
    return url ? [url] : []
  })

/** A command line that runs a single-quoted script in a shell: `/bin/zsh -lc 'echo hi'`, a quote in it as `'\''`. */
const WRAPPED_SCRIPT_RE = /^(?:\S*\/)?(?:ba|z)?sh -l?c '((?:[^']|'\\'')*)'$/

/** A command line with its shell wrapper (WRAPPED_SCRIPT_RE) read as the script it runs, unquoted; any other as is. */
export const unwrappedScript = (command: string): string => WRAPPED_SCRIPT_RE.exec(command)?.[1]?.replaceAll(`'\\''`, `'`) ?? command

/**
 * A command as Codex records it (an argv array or a string), with a shell wrapper read as its script: `bash -lc
 * <script>` as argv, or as one string (unwrappedScript).
 */
function commandLine(command: unknown): string | null {
  if (typeof command === 'string') return unwrappedScript(command)
  if (!Array.isArray(command) || !command.every((c) => typeof c === 'string')) return null
  const argv = command as string[]
  if (argv.length === 3 && /(^|\/)(ba|z)?sh$/.test(argv[0]!) && (argv[1] === '-lc' || argv[1] === '-c')) return argv[2]!
  return argv.join(' ')
}

/** What a tool call's parsed arguments act on: its command, else the first target key; null when neither. */
function argumentsTarget(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null
  return commandLine((args as Record<string, unknown>)['command']) ?? firstTargetString(args, CODEX_TARGET_KEYS)
}

/**
 * A free-form tool input (a custom tool's): JSON arguments when it is a JSON object, the first file of a patch, else
 * its first line that holds anything.
 */
function inputTarget(input: unknown): string | null {
  const parsed = parseJsonObject(input)
  if (parsed) return argumentsTarget(parsed)
  if (typeof input !== 'string') return null
  return PATCH_FILE_RE.exec(input)?.[1] ?? input.split('\n').find((l) => l.trim()) ?? null
}

/** The Codex app's code tools: JavaScript (`exec` input, `js` arguments' `code`) that calls the real tools. */
const CODE_TOOLS = new Set(['exec', 'js'])
const INNER_CALL_RE = /\btools\.([A-Za-z0-9_]+)\s*\(/g
/** The first target key with a string literal, in a call's arguments: `cmd: "rg foo"`, `path: 'a.png'`. */
const INNER_TARGET_RE = new RegExp(`\\b(?:${CALL_TARGET_KEYS.join('|')})\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\`[^\`]*\`)`)
/** Enough of a literal to fill a summary; a heredoc-sized one is cut before it is unquoted. */
const LITERAL_MAX = 4 * TOOL_SUMMARY_MAX

/** A quoted JavaScript string's text. */
function unquote(literal: string): string {
  if (literal.startsWith('"')) {
    try {
      return JSON.parse(literal) as string
    } catch {
      /* fall through: shown with its escapes */
    }
  }
  return literal.slice(1, -1)
}

/** A literal's text, a long one cut first (it is shown as one short line anyway) with its escapes read loosely. */
const literalText = (literal: string): string =>
  literal.length > LITERAL_MAX
    ? literal
        .slice(1, LITERAL_MAX)
        .replace(/\\[nrt]/g, ' ')
        .replace(/\\(.)/g, '$1')
    : unquote(literal)

/**
 * The first tool a code tool's script calls, as that tool's call: `tools.exec_command({ cmd: "rg foo" })` reads as
 * `exec_command` running `rg foo`, a patch as the file it first touches. Null when the script calls no tool.
 */
function innerCall(code: unknown): { name: string; summary: string | null } | null {
  if (typeof code !== 'string') return null
  INNER_CALL_RE.lastIndex = 0
  const call = INNER_CALL_RE.exec(code)
  if (!call) return null
  // Only this call's arguments: up to the script's next tool call.
  const next = INNER_CALL_RE.exec(code)
  const args = code.slice(call.index, next ? next.index : code.length)
  const target = INNER_TARGET_RE.exec(args)
  return { name: call[1]!, summary: target ? literalText(target[1]!) : (PATCH_FILE_RE.exec(args)?.[1] ?? null) }
}

/** A tool call as the thread shows it: a code tool's as the first tool its script calls, else as itself. */
function toolCall(name: string, code: unknown, target: () => string | null): ThreadToolCall {
  const call = (CODE_TOOLS.has(name) && innerCall(code)) || { name, summary: target() }
  return { name: call.name, summary: oneLine(call.summary) }
}

/**
 * A Codex rollout's lines as thread items: `response_item` user and assistant messages (developer and system items,
 * and the user items Codex injects itself, are skipped), and function, custom tool and local shell calls as tool calls,
 * with Codex's own web searches as `web_search` calls of their query. A code tool's call (the Codex app's `exec` and `js`) is shown as the first tool its script calls. Reasoning, tool
 * outputs and events are not part of the thread, but the text of tool outputs since Chad's last message is kept
 * (toolOutputs), to find folders macOS kept them from. Each `update_plan` call is a task-list call holding the whole
 * plan.
 */
export const parseCodexThread: ThreadParser = Object.assign(
  (lines: Parameters<ThreadParser>[0]) => codexReader()(lines, []),
  { incremental: codexReader },
)

function codexReader(): IncrementalThreadParser {
  // Commentary remains visible. Only a final answer in this turn can supply a draft.
  let hasAnswer = false
  let answerComplete: boolean | undefined
  let completedTurnId: string | undefined
  return (lines, items): ParsedThread => {
    const taskCalls: TaskCall[] = []
    let toolOutputs: string[] = []
    for (const line of lines) {
      const record = parseJsonObject<RolloutLine>(line.text)
      const p = record?.payload
      if (record?.type === 'event_msg') {
        if (p?.type === 'task_started' || p?.type === 'turn_aborted' || p?.type === 'task_complete') {
          answerComplete = p.type === 'task_complete' && hasAnswer
          completedTurnId = typeof p.turn_id === 'string' ? p.turn_id : undefined
          hasAnswer = false
        }
        continue
      }
      if (!record || record.type !== 'response_item' || !p) continue
      const id = itemId(p.id ?? p.call_id, line)
      const at = isoAt(record.timestamp)
      if (p.type === 'message') {
        const text = messageText(p.content)
        if (p.role === 'user') {
          // Codex's own injected messages are known by how their recorded text starts, before anything is taken off it.
          if (INJECTED_PREFIXES.some((prefix) => text.startsWith(prefix))) continue
          // Files Orbit attached ride ahead of the text as fileLine lines; they show as files, not as text.
          const { text: said, files } = userText(p.content)
          // A request Codex's live voice handed to the agent shows as what Chad said, without its wrapper.
          // Shell commands Chad ran from Orbit (`!cmd`) ride ahead of his next message; they show as commands with output.
          const typed = addShellItems(items, id, withoutOrbitContext(unwrapDelegation(said)), at)
          const images = messageImages(p.content)
          if (typed || images.length > 0 || files.length > 0) {
            hasAnswer = false
            if (answerComplete) answerComplete = false
            items.push({ kind: 'user', id, text: typed, at, ...withImages(images), ...withFiles(files) })
            toolOutputs = []
          }
        } else if (p.role === 'assistant') {
          const answer = withoutMemoryCitation(text)
          if (answer) {
            hasAnswer = p.phase !== 'commentary' && p.phase !== 'partial_answer'
            if (answerComplete || !hasAnswer) answerComplete = false
            items.push({ kind: 'assistant', id, text: answer, at })
          }
        }
      } else if (p.type === 'function_call' && typeof p.name === 'string') {
        const args = parseJsonObject<Record<string, unknown>>(p.arguments)
        addToolCall(items, id, toolCall(p.name, args?.['code'], () => argumentsTarget(args)))
        if (p.name === 'update_plan' && args && Array.isArray(args['plan'])) taskCalls.push({ id: null, update: { kind: 'replace', steps: readSteps(args['plan'], 'step') } })
      } else if (p.type === 'custom_tool_call' && typeof p.name === 'string') {
        const input = p.input
        addToolCall(items, id, toolCall(p.name, input, () => inputTarget(input)))
      } else if (p.type === 'local_shell_call') {
        addToolCall(items, id, { name: 'local_shell', summary: oneLine(commandLine(p.action?.command)) })
      } else if (p.type === 'web_search_call') {
        // Codex's own web search, which it runs itself: no output follows it.
        addToolCall(items, id, { name: 'web_search', summary: oneLine(webSearchTarget(p.action)) })
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output' || p.type === 'local_shell_call_output') {
        toolOutputs.push(resultTexts(p.output).join('\n'))
      }
    }
    return {
      items, taskCalls,
      ...(answerComplete !== undefined ? { answerComplete } : {}),
      ...(answerComplete && completedTurnId ? { completedTurnId } : {}),
      ...(toolOutputs.length > 0 ? { toolOutputs } : {}),
    }
  }
}

