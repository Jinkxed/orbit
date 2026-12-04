import { LEADING_COMMAND_TAG, outsideLine } from '../../../shared/outside'
import { isRecord } from '../../../shared/guards'
import { withImages } from '../../../shared/attachments'
import { readSteps, type TaskCall, type TaskUpdate } from '../../../shared/taskList'
import { addShellItems, addToolCall, claudeToolCall, imageDataUrl, withFiles, type NextStepAsk, type ParsedThread, type ThreadItem, type WaitingMessage } from '../../../shared/thread'
import { exists } from '../../fsErrors'
import { nonEmpty } from '../sources/util'
import {
  blocks,
  claudeProjectsDir,
  findTranscript,
  INTERRUPTED_PREFIX,
  isOrbitOrigin,
  isPromptEntry,
  machineWritten,
  orbitReplies,
  orbitReplyParts,
  pdfDocumentName,
  peerMessages,
  OrbitTurns,
  replyHash,
  textOf,
  typedParts,
  typedText,
  SESSION_ID_RE,
  type Entry,
} from '../../providers/claude/history'
import { isoAt, itemId, parseJsonObject, type RecordLine } from './tail'

/** The note the Claude app writes beside an attached image ("[Image: source: /path]", "[Image #1]"); the image shows instead. */
const IMAGE_NOTE_RE = /^\[Image(?: #\d+)?(?::[^\]\n]*)?\]\s*$/gm

/** Transcripts already found, by projects folder and session id; a remembered path is checked before it is used again. */
const transcripts = new Map<string, string>()

/** Read only: the CLI's transcript for a Claude session, found by its session id; null when none exists. */
export async function claudeTranscriptPath(nativeRef: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (!SESSION_ID_RE.test(nativeRef)) return null
  const dir = claudeProjectsDir(env)
  const key = `${dir}\0${nativeRef}`
  const known = transcripts.get(key)
  if (known && (await exists(known))) return known
  transcripts.delete(key)
  const path = await findTranscript(dir, nativeRef)
  if (path) transcripts.set(key, path)
  return path
}

/** The task-list tools: the desktop app's plan and wrap-up, the CLI's todo list. */
const PLAN_TOOL = 'mcp__ccd_turn__update_plan'
const WRAP_UP_TOOL = 'mcp__ccd_turn__wrap_up'
const TODO_TOOL = 'TodoWrite'

/** Whole numbers out of a recorded list (the desktop plan's 1-based step numbers). */
const stepNumbers = (value: unknown): number[] => (Array.isArray(value) ? value.filter((n): n is number => Number.isInteger(n)) : [])

/**
 * The change a tool call makes to the session's task list, or null when it makes none. The desktop app's plan tool
 * takes a whole list (`items`), `advance`, or `done`/`start` step numbers, and its wrap-up closes the list; the CLI's
 * TodoWrite always writes the whole list.
 */
function claudeTaskUpdate(name: string, input: unknown): TaskUpdate | null {
  const args = isRecord(input) ? input : {}
  if (name === TODO_TOOL) return Array.isArray(args['todos']) ? { kind: 'replace', steps: readSteps(args['todos'], 'content') } : null
  if (name === WRAP_UP_TOOL) return { kind: 'close' }
  if (name !== PLAN_TOOL) return null
  if (Array.isArray(args['items'])) return { kind: 'replace', steps: readSteps(args['items'], 'content') }
  if (args['advance'] === true) return { kind: 'advance' }
  const start = Number.isInteger(args['start']) ? (args['start'] as number) : null
  const done = stepNumbers(args['done'])
  return done.length > 0 || start !== null ? { kind: 'mark', done, start } : null
}

/**
 * The question a desktop wrap-up call (`callId`) puts in the app's next-step box (`ask`), with the labels of the answers
 * it offers (`actions`); null when it asks nothing, or the call has no id.
 */
function wrapUpAsk(callId: unknown, input: unknown): NextStepAsk | null {
  if (typeof callId !== 'string' || !isRecord(input)) return null
  const text = nonEmpty(input['ask'])?.trim()
  if (!text) return null
  const raw = input['actions']
  const actions = Array.isArray(raw) ? raw.flatMap((a: unknown) => nonEmpty(isRecord(a) ? a['label'] : null)?.trim() ?? []) : []
  return { id: callId, text, actions }
}

/**
 * A message sent while a turn ran, which the CLI records only as a `queued_command` attachment, as a user line; null
 * for any other line. It reads as typed when its origin is human, or absent with plain text (machineWritten); Orbit's
 * is marked meta so only orbitReplies can accept it; any other sender is dropped. The line's own meta flag stands.
 */
function queuedPrompt(e: Entry): Entry | null {
  const a = e.type === 'attachment' && isRecord(e.attachment) ? e.attachment : null
  if (a?.['type'] !== 'queued_command' || a['commandMode'] !== 'prompt') return null
  const origin = a['origin']
  const fromOrbit = isOrbitOrigin(origin)
  const typed = origin === undefined ? !machineWritten(textOf(a['prompt'])) : isRecord(origin) && origin['kind'] === 'human'
  if (!typed && !fromOrbit) return null
  return { ...e, type: 'user', isMeta: Boolean(e.isMeta || a['isMeta']) || fromOrbit, origin, message: { content: a['prompt'] } }
}

/** A message in the CLI's queue, with its replyHash for matching the line that takes it. */
interface Queued extends WaitingMessage {
  hash: string
}

/** Whether a text reads as a person typed it: something left once injected blocks go, and no machine wrapper. */
const personTyped = (text: string): boolean => typedText(text) !== '' && !machineWritten(text)

/**
 * A typed prompt as the thread shows it: a slash command the CLI recorded as tags reads as typed, and an attached
 * image's note goes (the image shows instead). Shell commands are taken out before (addShellItems).
 */
const shownPrompt = (typed: string): string => (LEADING_COMMAND_TAG.test(typed) ? outsideLine(typed) : typed).replace(IMAGE_NOTE_RE, '').trim()

/** Takes every queued message with one of these texts (one queued twice is recorded once). */
function take(queue: Queued[], texts: Iterable<string>): void {
  if (queue.length === 0) return
  const hashes = new Set<string>()
  for (const t of texts) if (t.trim()) hashes.add(replyHash(t))
  for (let i = queue.length - 1; i >= 0; i--) if (hashes.has(queue[i]!.hash)) queue.splice(i, 1)
}

/**
 * Follows the CLI's queue through one `queue-operation` line: an enqueue adds its message, a remove takes the one
 * with its text (folded into the running turn, or dropped). A dequeue names no message and the CLI dequeues by
 * priority, not age, so it takes nothing: the line the turn records takes its message (recordedTexts).
 */
function followQueue(queue: Queued[], e: Entry, line: RecordLine): void {
  const text = textOf(e.content)
  if (e.operation === 'enqueue' && text) queue.push({ id: itemId(undefined, line), text, at: isoAt(e.timestamp), hash: replyHash(text) })
  else if (e.operation === 'remove') take(queue, [text])
}

/**
 * The texts a recorded user line carries as the queue may have held them: as recorded, as typed, as shown (a slash
 * command, or a message whose image the CLI noted in its text), each peer message in it, and Orbit's replies in it
 * (`replies`, as the CLI verified them).
 */
function recordedTexts(e: Entry, replies: string[]): Set<string> {
  const raw = textOf(e.message?.content)
  const typed = typedText(raw)
  return new Set([raw, typed, shownPrompt(typed), ...peerMessages(raw), ...replies])
}

/**
 * A Claude transcript's lines as thread items. User lines count when they hold a typed prompt (a string or text
 * blocks) or a reply Orbit sent into the live session (orbitReplies); tool results, meta lines, compact summaries, system-sourced lines (task notifications), sidechain (sub-agent)
 * lines and the CLI's interrupt marker do not. A message sent while a turn ran (queuedPrompt) counts as a user line,
 * where it was recorded. Assistant text blocks are its messages; the CLI writes one line per content block, so text
 * lines of one message join into one item. Assistant `tool_use` blocks are tool calls; the plan,
 * todo and wrap-up calls among them are also the session's task-list calls, with their tool_use ids. Tool results
 * marked as errors name the calls that failed (`failedCalls`), so a failed plan call changes nothing. The text of tool
 * results since Chad's last message is kept (`toolOutputs`), to find folders macOS kept them from. Messages still
 * in the CLI's queue at the end (enqueued, and not yet folded into a turn or recorded as one's prompt) are `waiting`,
 * plain text only; a queue line names no sender, so the caller decides whose they are.
 */
export function parseClaudeThread(lines: RecordLine[]): ParsedThread {
  const items: ThreadItem[] = []
  const taskCalls: TaskCall[] = []
  const failedCalls: string[] = []
  /** The text of each tool result since the last message Chad sent (ParsedThread.toolOutputs). */
  let toolOutputs: string[] = []
  /** The message id of the last assistant item, so the next text line of the same message joins it. */
  let lastMessageId: unknown = null
  const queue: Queued[] = []
  /** The turn a rename request Orbit posted starts: exactly its expected lines are hidden (Stop's loop turn shows). */
  const renaming = new OrbitTurns(['rename'])
  /**
   * The next-step question the latest wrap-up asked: open until anything but a tool result reaches the session, a later
   * tool call starts more work, or the call failed. Typed by assertion: the forEach below sets it, and narrowing
   * does not follow it there.
   */
  let ask = null as NextStepAsk | null
  for (const line of lines) {
    const read = parseJsonObject<Entry>(line.text)
    if (!read || read.isSidechain) continue
    if (read.type === 'queue-operation') {
      followQueue(queue, read, line)
      continue
    }
    const e = queuedPrompt(read) ?? read
    // A rename turn Orbit posted is hidden, but it is a turn: the question before it is past.
    if (renaming.hide(e)) {
      ask = null
      continue
    }
    const id = itemId(e.uuid, line)
    const at = isoAt(e.timestamp)
    if (e.type === 'user') {
      let toolResult = false
      for (const b of blocks(e.message?.content)) {
        if (b.type !== 'tool_result') continue
        toolResult = true
        if ((b as { is_error?: unknown }).is_error === true && typeof b.tool_use_id === 'string') {
          failedCalls.push(b.tool_use_id)
          if (ask?.id === b.tool_use_id) ask = null
        }
        toolOutputs.push(textOf((b as { content?: unknown }).content))
      }
      const replies = orbitReplies(e)
      if (!toolResult && queue.length > 0) take(queue, recordedTexts(e, replies))
      // Anything that reaches the session other than a tool's result starts a turn, shown as Chad's or not (another
      // session's message, a command, a wake-up): the question is past.
      if (!toolResult) ask = null
      if (replies.length > 0) {
        // Files Orbit sent into the live session went as fileLine lines ending each reply (several may join in one line):
        // they show as files, not as text. The replies' shell commands go ahead of their words (joinShellMessages).
        const { text, files } = orbitReplyParts(replies)
        const said = addShellItems(items, id, text.trim(), at)
        if (said || files.length > 0) {
          items.push({ kind: 'user', id, text: said, at, ...withFiles(files) })
          toolOutputs = []
        }
        continue
      }
      if (!isPromptEntry(e)) continue
      // Files Orbit sent by path ride ahead of the words (typedParts); they show as files, not as text.
      const { text: raw, files: byPath } = typedParts(textOf(e.message?.content))
      if (raw.startsWith(INTERRUPTED_PREFIX)) continue
      // Shell commands Chad ran (`!cmd`, in Claude Code or in Orbit) show as commands with their output, before his words.
      const text = shownPrompt(addShellItems(items, id, raw, at))
      const images = blocks(e.message?.content).flatMap((b) => {
        const source = (b as { source?: { type?: unknown; media_type?: unknown; data?: unknown } }).source
        const url = b.type === 'image' && source?.type === 'base64' ? imageDataUrl(source.media_type, source.data) : null
        return url ? [url] : []
      })
      const files = [...blocks(e.message?.content).flatMap((b) => pdfDocumentName(b) ?? []), ...byPath]
      if (text || images.length > 0 || files.length > 0) {
        items.push({ kind: 'user', id, text, at, ...withImages(images), ...withFiles(files) })
        toolOutputs = []
      }
    } else if (e.type === 'assistant') {
      const messageId = e.message?.id
      blocks(e.message?.content).forEach((b, i) => {
        const blockId = i === 0 ? id : `${id}:${i}`
        if (b.type === 'tool_use' && typeof b.name === 'string') {
          addToolCall(items, blockId, claudeToolCall(b.name, b.input))
          const update = claudeTaskUpdate(b.name, b.input)
          if (update) taskCalls.push({ id: typeof b.id === 'string' ? b.id : null, update })
          ask = b.name === WRAP_UP_TOOL ? wrapUpAsk(b.id, b.input) : null
        } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          const last = items.at(-1)
          if (last?.kind === 'assistant' && typeof messageId === 'string' && messageId === lastMessageId) last.text += `\n\n${b.text.trim()}`
          else items.push({ kind: 'assistant', id: blockId, text: b.text.trim(), at })
          lastMessageId = messageId
        }
      })
    }
  }
  // Plain text only: a queued task notification or another session's wrapped message is no one's typed reply.
  const waiting = queue.flatMap(({ id, text, at }) => (personTyped(text) ? [{ id, text: text.trim(), at }] : []))
  return {
    items,
    taskCalls,
    ...(failedCalls.length > 0 ? { failedCalls } : {}),
    ...(waiting.length > 0 ? { waiting } : {}),
    ...(toolOutputs.length > 0 ? { toolOutputs } : {}),
    ...(ask ? { ask } : {}),
  }
}

