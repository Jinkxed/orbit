import { createHash } from 'node:crypto'
import { open, readdir, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanFileName, FILE_FALLBACK_NAME, parseFileLines, PDF_FALLBACK_NAME, PDF_MEDIA_TYPE } from '../../../shared/attachments'
import { joinShellMessages, splitShellBlocks } from '../../../shared/shell'
import { isRecord, trimmedText } from '../../../shared/guards'
import { RENAME_ANSWER, RENAME_REQUEST_PREFIX, RENAME_TOOL } from '../../rename/request'
import { isMissing } from '../../fsErrors'
import type { BackgroundSpan, ProviderHistory, ProviderHistoryTurn } from '../types'
import { writesOwnRecords } from '../../../shared/jobs'
import { LEADING_COMMAND_TAG } from '../../../shared/outside'
import { liveBackgroundJobs } from '../../../shared/status'
import { latestHeadline, textLine } from '../../../shared/text'
import { thoughtStep, type NextStepAsk } from '../../../shared/thread'
import type { BackgroundJob, SessionStep } from '../../../shared/types'
import { applyEntry, finishTailScan, newJobScan, resumeScan, tailScan, type JobScan, type JobStart, type ScanEntry } from './background'
import { claudeConfigDir } from './configDir'
import { describeJobs, stepOf } from './jobs'
import { isStopLoopText } from './stopLoop'

/** At most this much of a transcript is parsed: its tail. */
export const CLAUDE_TAIL_BYTES = 2 * 1024 * 1024
/** How far back, in all, the reader looks for a `last-prompt` line naming a prompt outside the tail. */
const CLAUDE_PROMPT_SCAN_BYTES = 16 * 1024 * 1024
/** At most this much of a transcript's head is read to find where a session ran and its first prompt. */
export const CLAUDE_HEAD_BYTES = 256 * 1024
/**
 * The line the head ends in is read whole up to this size: a first prompt carrying pasted images is one line of
 * several hundred KB that starts inside the head and runs past it.
 */
export const CLAUDE_HEAD_LINE_MAX = 16 * 1024 * 1024

/** The first message of a session whose first prompt is only pasted images. */
export const IMAGE_PROMPT = 'Pasted image'
/** The first message of a session whose first prompt is only PDFs (with images or without). */
export const PDF_PROMPT = PDF_FALLBACK_NAME
/** The first message of a session whose first prompt is only files Claude reads by path (no PDF among them). */
export const FILE_PROMPT = FILE_FALLBACK_NAME
/** The first message of a session whose first prompt is only a document that is no PDF (a text document, say). */
export const DOCUMENT_PROMPT = 'Attached document'
/** What Claude's record says for a prompt Orbit sent with attachments and no words (recovery matches it to such a send). */
export const ATTACHMENTS_ONLY_PROMPTS: ReadonlySet<string> = new Set([IMAGE_PROMPT, PDF_PROMPT, FILE_PROMPT])

/** Session ids Orbit hands the CLI are UUIDs; anything with a path character never names a transcript. */
export const SESSION_ID_RE = /^[A-Za-z0-9-]+$/
/** How the CLI marks an interrupted turn: a user line it writes itself, never a prompt. */
export const INTERRUPTED_PREFIX = '[Request interrupted by user'
/** The model the CLI records on messages it writes itself. */
export const SYNTHETIC_MODEL = '<synthetic>'
/** The newline byte records are split on. */
export const NEWLINE = 0x0a

/**
 * Where the CLI keeps its session transcripts: CLAUDE_PROJECTS_DIR (Orbit's own override), else the projects folder in
 * claudeConfigDir ($CLAUDE_CONFIG_DIR, which the CLI honors, else ~/.claude).
 */
export function claudeProjectsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env['CLAUDE_PROJECTS_DIR'] || join(claudeConfigDir(env), 'projects')
}

/**
 * The CLI's own transcript for a session: `<projects>/<encoded cwd>/<sessionId>.jsonl`. Every project folder is
 * checked rather than re-deriving the CLI's cwd encoding; if several hold the id, the newest wins.
 */
export async function findTranscript(projectsDir: string, sessionId: string): Promise<string | null> {
  let dirs: string[]
  try {
    dirs = await readdir(projectsDir)
  } catch (err) {
    if (isMissing(err)) return null
    throw err
  }
  const found = await Promise.all(
    dirs.map(async (dir) => {
      const path = join(projectsDir, dir, `${sessionId}.jsonl`)
      try {
        return { path, mtimeMs: (await stat(path)).mtimeMs }
      } catch (err) {
        if (isMissing(err)) return null
        throw err
      }
    }),
  )
  let best: { path: string; mtimeMs: number } | null = null
  for (const f of found) if (f && (!best || f.mtimeMs > best.mtimeMs)) best = f
  return best?.path ?? null
}

/** The longest project folder name the CLI writes whole; a longer one is cut and given a hash of the path. */
const PROJECT_NAME_MAX = 200

/** The CLI's string hash (Java's String.hashCode over UTF-16 code units), as Claude Code 2.1.319 computes it. */
function cliHash(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0
  return h
}

/**
 * The project folder name the CLI gives a cwd, as Claude Code 2.1.319 does: every character but an ASCII letter or digit
 * as '-', and past PROJECT_NAME_MAX characters, the first PROJECT_NAME_MAX and the path's hash in base 36.
 */
function claudeProjectName(path: string): string {
  const name = path.replace(/[^a-zA-Z0-9]/g, '-')
  return name.length > PROJECT_NAME_MAX ? `${name.slice(0, PROJECT_NAME_MAX)}-${Math.abs(cliHash(path)).toString(36)}` : name
}

/**
 * Where the CLI keeps a session it runs in `cwd`: `<projects>/<claudeProjectName(cwd)>/<id>.jsonl`. `cwd` is the CLI's
 * own, a resolved path (`/private/var`, never `/var`): a folder Orbit picks is resolved (realpath) before it is named.
 */
export const claudeTranscriptFile = (projectsDir: string, cwd: string, sessionId: string): string =>
  join(projectsDir, claudeProjectName(cwd), `${sessionId}.jsonl`)

/**
 * Bytes [start, end) followed by `carry` (the cut head of the chunk after it), split where its whole lines begin:
 * `body` holds whole lines from byte `bodyStart` on, and `carry` is the first line, cut when start is past 0 (unless
 * `lineStart` says start is a line start), handed back for the chunk before.
 */
export async function readWindow(
  handle: FileHandle,
  start: number,
  end: number,
  carry: Buffer,
  lineStart = start === 0,
): Promise<{ body: Buffer; bodyStart: number; carry: Buffer }> {
  const buf = Buffer.allocUnsafe(end - start)
  const { bytesRead } = await handle.read(buf, 0, buf.length, start)
  const read = buf.subarray(0, bytesRead)
  const all = carry.length ? Buffer.concat([read, carry]) : read
  if (lineStart) return { body: all, bodyStart: start, carry: Buffer.alloc(0) }
  const nl = all.indexOf(NEWLINE)
  if (nl === -1) return { body: Buffer.alloc(0), bodyStart: end, carry: all }
  return { body: all.subarray(nl + 1), bodyStart: start + nl + 1, carry: all.subarray(0, nl) }
}

/**
 * The whole lines of bytes [start, end) followed by `carry` (the cut head of the chunk after it). When start is
 * past 0 the first line may be cut, so it is handed back as the next carry instead.
 */
async function readFileLines(handle: FileHandle, start: number, end: number, carry: Buffer): Promise<{ lines: string[]; carry: Buffer }> {
  const window = await readWindow(handle, start, end, carry)
  return { lines: window.body.length ? window.body.toString('utf8').split('\n') : [], carry: window.carry }
}

export interface Entry {
  uuid?: unknown
  type?: unknown
  cwd?: unknown
  entrypoint?: unknown
  timestamp?: unknown
  isMeta?: unknown
  isSidechain?: unknown
  isCompactSummary?: unknown
  isApiErrorMessage?: unknown
  promptSource?: unknown
  lastPrompt?: unknown
  /** Who sent a message the CLI did not get from its own user (`{ kind: 'peer', from, body? }` for an inbox message). */
  origin?: unknown
  /** What an `attachment` line carries (`{ type, ... }`), such as a message the person sent while a turn ran. */
  attachment?: unknown
  /** A `queue-operation` line's operation (`enqueue`, `dequeue`, `remove`) and, for enqueue and remove, the message. */
  operation?: unknown
  content?: unknown
  message?: { id?: unknown; content?: unknown; stop_reason?: unknown; model?: unknown }
}

/**
 * The text of a `last-prompt` line (the CLI repeats one after each prompt), or null for any other line, and for a
 * message Orbit wrote itself (orbitAuthored: no prompt of Chad's).
 */
const lastPromptOf = (e: Entry): string | null =>
  e.type === 'last-prompt' && typeof e.lastPrompt === 'string' && orbitAuthored(e) === null ? e.lastPrompt : null

/** Where a fileLine block starts in a prompt: a line beginning as one (fileLine's prefix, or an old PDF one's). */
const FILE_BLOCK_START = /(?:^|\n)Attached (?:file|PDF) "/

/**
 * A `last-prompt` text as promptText gives a prompt: what was typed (typedParts), FILE_PROMPT when files were all of it.
 * The CLI cuts a long one short with an ellipsis, which can land inside the file lines after the words; then the words
 * before the block are what was typed.
 */
function lastPromptText(text: string): string {
  const parts = typedParts(text)
  if (parts.files.length > 0 || !text.endsWith('…')) return orFilePrompt(parts)
  const cut = text.search(FILE_BLOCK_START)
  return cut === -1 ? text : text.slice(0, cut).trim() || FILE_PROMPT
}

/** The newest `last-prompt` text among these lines, or null. */
function newestLastPrompt(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (!line.includes('"last-prompt"')) continue
    try {
      const text = lastPromptOf(JSON.parse(line) as Entry)
      if (text !== null) return text
    } catch {
      // a torn line
    }
  }
  return null
}

export type Block = {
  type?: unknown
  text?: unknown
  name?: unknown
  id?: unknown
  tool_use_id?: unknown
  is_error?: unknown
  content?: unknown
  input?: unknown
  title?: unknown
  source?: unknown
  /** A `thinking` block's thinking: empty unless the CLI was asked for summarized thinking. */
  thinking?: unknown
}

/** A PDF a prompt carries (a `document` block of a PDF; a text document is no PDF): its title as shown (cleanFileName), else null. */
export function pdfDocumentName(b: Block): string | null {
  if (b.type !== 'document' || !isRecord(b.source) || b.source['media_type'] !== PDF_MEDIA_TYPE) return null
  return cleanFileName(b.title, PDF_FALLBACK_NAME)
}

/** The tool Claude asks the person a question with; until its result lands, the turn waits on them. */
const ASK_TOOL = 'AskUserQuestion'

export const blocks = (content: unknown): Block[] => (Array.isArray(content) ? (content as Block[]) : [])

/** The desktop app's wrap-up tool: it closes the task list, and can end the turn on a question in its next-step box. */
export const WRAP_UP_TOOL = 'mcp__ccd_turn__wrap_up'

/**
 * The question a wrap-up call (`callId`) puts in the app's next-step box (`ask`), with the labels of the answers it
 * offers (`actions`); null when it asks nothing, or the call has no id.
 */
function wrapUpAsk(callId: unknown, input: unknown): NextStepAsk | null {
  if (typeof callId !== 'string' || !isRecord(input)) return null
  const text = trimmedText(input['ask'])
  if (!text) return null
  const raw = input['actions']
  const actions = Array.isArray(raw) ? raw.flatMap((a: unknown) => trimmedText(isRecord(a) ? a['label'] : null) ?? []) : []
  return { id: callId, text, actions }
}

/**
 * The question a Claude record's turn ended on in the desktop app's next-step box, followed line by line (`line`, every
 * line in order, the ones a parser hides too, sub-agent lines left out). A wrap-up call that asks one opens it; it
 * closes once anything but a tool's result reaches the session (shown as a message or not: another session's, a
 * command, a wake-up, a message sent while a turn ran, a turn Orbit starts), once a later tool call starts more work, or
 * when the wrap-up call itself failed. The thread's box and the board's waits-on-you both read it, so they open and
 * close together.
 */
export class NextStepQuestion {
  #ask: NextStepAsk | null = null

  get ask(): NextStepAsk | null {
    return this.#ask
  }

  line(e: Entry): void {
    if (e.type === 'assistant') {
      for (const b of blocks(e.message?.content)) if (b.type === 'tool_use') this.#ask = b.name === WRAP_UP_TOOL ? wrapUpAsk(b.id, b.input) : null
    } else if (!this.#ask) {
      return
    } else if (e.type === 'user') {
      const { id } = this.#ask
      let result = false
      for (const b of blocks(e.message?.content)) {
        if (b.type !== 'tool_result') continue
        result = true
        if (b.is_error === true && b.tool_use_id === id) this.#ask = null
      }
      if (!result) this.#ask = null
    } else if (e.type === 'attachment' && isRecord(e.attachment) && e.attachment['type'] === 'queued_command') {
      this.#ask = null
    }
  }
}

export const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : blocks(content)
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text as string)
        .join('\n')

/** The tags a local command's output comes in: the CLI writes them as a user line when a slash command runs without Claude (/model, /mcp). */
const LOCAL_OUTPUT_TAGS = ['local-command-stdout', 'local-command-stderr']
const LOCAL_OUTPUT_RE = new RegExp(`<(?:${LOCAL_OUTPUT_TAGS.join('|')})>`)

/**
 * Blocks the Claude app and its harness write into a prompt's text, never typed by the person: reminders, events from
 * other sessions and CI, task notifications, a local command's output, injected context.
 */
const INJECTED_TAGS = [
  'system-reminder',
  'side-sessions-event',
  'ci-monitor-event',
  'task-notification',
  ...LOCAL_OUTPUT_TAGS,
  'local-command-caveat',
  'user-prompt-submit-hook',
  'orbit_context',
  'recent-project-folders',
]
const INJECTED_BLOCK_RE = new RegExp(`<(${INJECTED_TAGS.join('|')})(?:\\s[^>]*)?>[\\s\\S]*?</\\1>`, 'g')

/** A prompt's text without the blocks the harness injected into it. */
export const typedText = (text: string): string => (text.includes('</') ? text.replace(INJECTED_BLOCK_RE, '') : text).trim()

/**
 * A Claude prompt's text as typed, and the files Orbit sent with it by path: without what the harness injected (typedText)
 * and without the fileLine block Orbit put after the words (the adapter's wireMessage, as an inbox post carries them),
 * whose names come back as files.
 */
export const typedParts = (text: string): { text: string; files: string[] } => parseFileLines(typedText(text), 'end')

/** A message's words, or FILE_PROMPT when files were all it carried; empty when it carried neither. */
const orFilePrompt = ({ text, files }: { text: string; files: string[] }): string => text || (files.length > 0 ? FILE_PROMPT : '')

/** Who Orbit's replies into a live session's inbox say they are from (deliver.ts sends it). */
export const ORBIT_PEER = 'orbit'

/**
 * A process Orbit posted replies from: its pid, when it started, and the last time Orbit used it (its last post, or
 * its quit); `end` null while it is the running Orbit. Epoch ms.
 */
export interface OrbitPoster {
  pid: number
  start: number
  end: number | null
  /** The replies it posted, as replyHash: a line from it counts only for text Orbit sent. */
  sent: string[]
}

/** Letters and digits only, spaced: what is left of a text whatever the CLI's tag neutralizer did to its markup. */
export const bareText = (text: string): string => text.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/** A reply's fingerprint, the same before and after the CLI neutralizes its tags: sha256 of its bare text (or of the text, when it has no letters or digits). */
export const replyHash = (text: string): string => createHash('sha256').update(bareText(text) || text.trim()).digest('hex')

/**
 * The processes Orbit posted replies from: a peer line is Orbit's only when the CLI verified its sender as one of these
 * (origin.verifiedPeerPid) and the line was written while that process was Orbit's (its timestamp in [start, end], with
 * POSTER_GRACE_MS after a closed end), and only for a message whose text Orbit sent from it (its replyHash among
 * `sent`), so a later process on a reused pid, even inside the grace, is never taken for Orbit. The `from` a line
 * names, and anything in its text, are the sender's own words and prove nothing.
 */
const orbitPosters = new Map<string, OrbitPoster & { sentSet: Set<string> }>()

/** Trusts these processes as Orbit's own senders (see orbitPosters); one already known by pid and start is replaced. */
export function trustOrbitPosters(posters: Iterable<OrbitPoster>): void {
  for (const p of posters) if (Number.isInteger(p.pid) && p.pid > 0) orbitPosters.set(`${p.pid}:${p.start}`, { ...p, sentSet: new Set(p.sent) })
}

/** Forgets every trusted sender (tests). */
export function forgetOrbitPosters(): void {
  orbitPosters.clear()
}

/**
 * How long after a closed window's end a line still counts as that poster's: a session reads its inbox only between
 * tool calls, so a reply posted just before Orbit quit can be written after a long one.
 */
export const POSTER_GRACE_MS = 10 * 60_000

/**
 * The trusted posters with process `pid` whose window holds `at` (epoch ms), up to POSTER_GRACE_MS past a closed
 * window's end.
 */
const postersAt = (pid: number, at: number) =>
  [...orbitPosters.values()].filter((p) => p.pid === pid && at >= p.start && (p.end === null || at <= p.end + POSTER_GRACE_MS))

/** How the CLI opens a peer message it puts before the model: idle, or read while a turn runs. */
const PEER_PREFIXES = [
  'Another Claude session sent a message while you were working:\n',
  'A peer session sent a message while you were working:\n',
  'Another Claude session sent a message:\n',
]
/**
 * Whether a message that names no sender reads as machine-written: once the injected blocks are taken off, it opens
 * with a tag (another session's wrapper, a CI or side-session event, or any wrapper the CLI adds later) or with the
 * CLI's peer preface. This fails closed: no field marks a line as typed by a person, so only plain text counts.
 */
export const machineWritten = (text: string): boolean => {
  // Shell-mode blocks (`!cmd`, from Claude Code or Orbit) are Chad's own, so they never mark a message as a machine's.
  // What follows them keeps its indentation, which says nothing of who wrote it.
  const rest = splitShellBlocks(typedText(text)).text.trimStart()
  return /^<[A-Za-z][\w-]*[\s/>]/.test(rest) || PEER_PREFIXES.some((p) => rest.startsWith(p))
}
/** How the CLI's note after a peer message starts. */
const PEER_TRAILER = '\n\nThis came from another Claude session'
/**
 * One cross-session wrapper at the very start of the text: its anchored opener (attributes only), its body, and the
 * close that ends the text or comes right before the next wrapper (a close quoted inside the body is part of it).
 */
const LEADING_WRAPPER_RE = /^<cross-session-message(?: [a-z-]+="[^"<>]*")*>\n?([\s\S]*?)\n?<\/cross-session-message>(?=\n*(?:<cross-session-message[ >]|$))\n*/

/**
 * The messages of a peer line as the model reads them: the CLI's opening sentence and closing note taken off, then
 * either the wrappers at the top level of what is left (read while a turn ran, or merged), each one's body, or that
 * text itself (the idle form, unwrapped). Only wrappers that start the text count, so a wrapper quoted inside a
 * message is part of that message.
 */
export function peerMessages(content: string): string[] {
  const prefix = PEER_PREFIXES.find((p) => content.startsWith(p))
  if (!prefix) return []
  let rest = content.slice(prefix.length)
  const trailer = rest.lastIndexOf(PEER_TRAILER)
  if (trailer !== -1) rest = rest.slice(0, trailer)
  const wrapped: string[] = []
  for (let m = LEADING_WRAPPER_RE.exec(rest); m; m = LEADING_WRAPPER_RE.exec(rest)) {
    wrapped.push(m[1]!)
    rest = rest.slice(m[0].length)
  }
  return wrapped.length ? wrapped : [rest]
}

/** Whether a line's origin names Orbit as its peer sender (who sent it is then checked against orbitPosters). */
export const isOrbitOrigin = (origin: unknown): origin is Record<string, unknown> =>
  isRecord(origin) && origin['kind'] === 'peer' && origin['from'] === ORBIT_PEER

/**
 * The replies Orbit sent into a live session that one transcript line holds: a user line from a peer whose sender
 * the CLI verified as Orbit's own process at the time the line was written (orbitPosters) and that names itself
 * `orbit`. The messages come from what the CLI recorded: each joined member's body (a merged line: all from that one
 * sender), else origin.body, else the line's text (peerMessages). Empty for any other line, other sessions' messages
 * included whatever their text says. The text is as the CLI recorded it, before any display clean-up.
 */
export function orbitReplies(e: Entry): string[] {
  const origin = e.origin
  if (e.type !== 'user' || !isOrbitOrigin(origin)) return []
  const pid = origin['verifiedPeerPid']
  const at = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : Number.NaN
  const posters = typeof pid === 'number' && !Number.isNaN(at) ? postersAt(pid, at) : []
  if (!posters.length) return []
  // A merged line's members share the line's verified sender: the CLI's origin schema describes `members` as "the
  // joined messages" on "a prompt that joins several queued messages from this sender".
  const members = Array.isArray(origin['members']) ? origin['members'] : null
  const messages = members
    ? members.flatMap((m) => (isRecord(m) && typeof m['body'] === 'string' ? [m['body']] : []))
    : typeof origin['body'] === 'string'
      ? [origin['body']]
      : peerMessages(textOf(e.message?.content))
  // Each message counts only when that poster sent its text: a reused pid inside the window cannot pass its own.
  return messages.filter((m) => posters.some((p) => p.sentSet.has(replyHash(m))))
}

/**
 * The text of the Orbit replies a line holds (orbitReplies), as orbitReplyParts gives it (FILE_PROMPT when files were
 * all they carried); null when it holds none, or only a rename request.
 */
export function orbitReplyText(e: Entry): string | null {
  const replies = orbitReplies(e)
  if (!replies.length || isRenameOnly(replies)) return null
  return orFilePrompt(orbitReplyParts(replies))
}

/**
 * Orbit replies as Chad wrote them: each without the file lines ending it (inboxText), then joined with every reply's
 * shell commands ahead of their words (joinShellMessages); and those files' names.
 */
export function orbitReplyParts(replies: readonly string[]): { text: string; files: string[] } {
  const parts = replies.map((r) => parseFileLines(r, 'end'))
  return { text: joinShellMessages(parts.map((p) => p.text).filter(Boolean)), files: parts.flatMap((p) => p.files) }
}

const isRenameOnly = (replies: string[]): boolean => replies.every((r) => r.startsWith(RENAME_REQUEST_PREFIX))

/**
 * Whether the line is a rename request Orbit itself posted (orbitReplies verified its sender and text). Its turn, the
 * request and Claude's one-word answer, is Orbit's housekeeping: neither a prompt of Chad's nor a reply to show.
 */
export function isOrbitRenameRequest(e: Entry): boolean {
  const replies = orbitReplies(e)
  return replies.length > 0 && isRenameOnly(replies)
}

/** A turn Orbit itself starts in a session: a rename request it posted, or the message its Stop sent to end the loops. */
export type OrbitTurnKind = 'rename' | 'stopLoop'

/**
 * What Orbit itself wrote into the session, never a prompt of Chad's: a rename request it posted (isOrbitRenameRequest)
 * or the message its Stop sent to end the loops (isStopLoopRequest; on a `last-prompt` line, which names no sender, by
 * its text alone). Null for anything else.
 */
export function orbitAuthored(e: Entry): OrbitTurnKind | null {
  if (e.type === 'last-prompt') return typeof e.lastPrompt === 'string' && isStopLoopText(e.lastPrompt) ? 'stopLoop' : null
  if (isStopLoopRequest(e)) return 'stopLoop'
  return isOrbitRenameRequest(e) ? 'rename' : null
}

/**
 * Follows the turns Orbit itself starts (orbitAuthored) of the kinds given, so a reader can leave them out, each by its
 * own policy. The CLI's bookkeeping beside a message (queue operations, attachments, system lines) neither belongs to
 * a turn nor ends it.
 * - rename: exactly its expected lines: the request, Claude's call to RENAME_TOOL, that call's own result, and the
 *   answer RENAME_ANSWER (thinking blocks aside). Any other line ends the turn and is read as usual, so nothing else
 *   Claude does after the request is hidden.
 * - stopLoop: whatever Claude says or does in it, every user and assistant line from the message until the turn ends:
 *   with an assistant line that ends the turn (`stop_reason: end_turn`) or an API error, both hidden; with the
 *   interrupt marker, hidden; or with the next message that starts a turn of its own (a prompt, or a scheduled firing),
 *   which is read as usual. The thread view leaves this kind in: there Claude's answer shows.
 */
export class OrbitTurns {
  private open: OrbitTurnKind | null = null
  private readonly calls = new Set<string>()

  constructor(private readonly kinds: readonly OrbitTurnKind[]) {}

  hide(e: Entry): boolean {
    if (e.type !== 'user' && e.type !== 'assistant') return false
    const started = e.type === 'user' ? orbitAuthored(e) : null
    if (started !== null && this.kinds.includes(started)) {
      this.open = started
      this.calls.clear()
      return true
    }
    if (this.open === 'rename') {
      if (this.expected(e)) return true
      this.open = null
      return false
    }
    return this.open === 'stopLoop' && this.inStopLoop(e)
  }

  /** Whether a line belongs to the stop-loop turn (hidden); the line that ends it closes the turn. */
  private inStopLoop(e: Entry): boolean {
    if (e.type === 'assistant') {
      if (e.message?.stop_reason === 'end_turn' || e.isApiErrorMessage === true) this.open = null
      return true
    }
    if (textOf(e.message?.content).trimStart().startsWith(INTERRUPTED_PREFIX)) {
      this.open = null
      return true
    }
    if (isPromptEntry(e) || (e as { wakeupSource?: unknown }).wakeupSource !== undefined) {
      this.open = null
      return false
    }
    return true
  }

  /** Whether a line is one the rename turn expects. */
  private expected(e: Entry): boolean {
    const content = blocks(e.message?.content)
    if (e.type === 'assistant') {
      const calls: string[] = []
      const ok =
        content.length > 0 &&
        content.every((b) => {
          if (b.type === 'thinking' || b.type === 'redacted_thinking') return true
          if (b.type === 'text') return typeof b.text === 'string' && b.text.trim() === RENAME_ANSWER
          if (b.type === 'tool_use' && b.name === RENAME_TOOL && typeof b.id === 'string') return calls.push(b.id) > 0
          return false
        })
      if (ok) for (const id of calls) this.calls.add(id)
      return ok
    }
    if (e.type === 'user') {
      return content.length > 0 && content.every((b) => b.type === 'tool_result' && typeof b.tool_use_id === 'string' && this.calls.has(b.tool_use_id))
    }
    return false
  }
}

/**
 * A prompt the user (or Orbit for the user) typed, without what the harness injected into it; not a tool result,
 * reminder, summary or task notification, and null when nothing typed is left. A reply Orbit sent into the live
 * session (orbitReplyText) is one too: Chad typed it in Orbit.
 */
export function promptText(e: Entry): string | null {
  const reply = orbitReplyText(e)
  if (reply !== null) return reply.trim() || null
  if (!isPromptEntry(e)) return null
  const content = e.message?.content
  const { text: typed, files } = typedParts(textOf(content))
  if (typed) return typed
  const attached = blocks(content)
  if (attached.some((b) => pdfDocumentName(b) !== null)) return PDF_PROMPT
  if (files.length > 0) return FILE_PROMPT
  if (attached.some((b) => b.type === 'image')) return IMAGE_PROMPT
  return attached.some((b) => b.type === 'document') ? DOCUMENT_PROMPT : null
}

/**
 * Whether a user line is a prompt someone sent: not meta, a summary, system-sourced, a tool result, or a message Orbit
 * wrote itself (orbitAuthored).
 */
export function isPromptEntry(e: Entry): boolean {
  if (e.isMeta || e.isCompactSummary || e.promptSource === 'system' || orbitAuthored(e) !== null) return false
  return !blocks(e.message?.content).some((b) => b.type === 'tool_result')
}

/**
 * Whether a user line is the message Orbit's Stop sent to end the session's loops: it starts with the tag, the CLI
 * recorded it as an SDK host's (`promptSource: sdk`, as for every message Orbit writes to a child it drives), and it
 * names no origin. The Claude app records a typed prompt as `sdk` too, but with `origin: {kind: "human"}`, and a
 * terminal records it otherwise, so a person's line that starts with the tag stays theirs. (Orbit's inbox replies are
 * checked by orbitReplies; this message goes to the child's own input, which no peer check covers.)
 */
export function isStopLoopRequest(e: Entry): boolean {
  return e.type === 'user' && e.promptSource === 'sdk' && e.origin === undefined && isStopLoopText(textOf(e.message?.content))
}

const newer = (a: string | null, b: string): string => (a !== null && Date.parse(a) >= Date.parse(b) ? a : b)

/**
 * Turns from transcript lines. A turn starts at a prompt; it is completed by an assistant message with
 * stop_reason end_turn (its text is the final answer), failed by a CLI API error message, interrupted by the
 * CLI's "[Request interrupted by user]" marker, and otherwise still in progress. Activity before the first prompt
 * in the window belongs to a turn whose prompt was cut off, so it gets a turn with a null prompt; so does Claude working
 * again after a turn ended without a typed prompt (a system message, a background task's report). Each turn's lastAt is
 * its last line's time, and its turnId the uuid of the line that began it.
 */
function parseTranscript(
  lines: string[],
  /**
   * The lines start partway into the transcript (a tail window): a turn already running at the first of them began on a
   * line not read, so its start is unknown (null), where its first line read would move as the window does.
   */
  cut: boolean,
  /** Told each line that parses, with its index, as parsed (the background scan reads the same entries). */
  onEntry?: (e: Entry, index: number) => void,
): Omit<ProviderHistory, 'precision'> & { lastPrompt: string | null; firstAt: string | null; lastModel: string | null; awaitingUser: boolean } {
  const turns: ProviderHistoryTurn[] = []
  let turn: ProviderHistoryTurn | null = null
  /** The newest turn's assistant lines, so its latest step (stepOf) is found once, at the end. */
  let said: Entry[] = []
  /** Turns Claude has written in: a local command's turn never is, so its output ends only a turn Claude never answered. */
  const answered = new WeakSet<ProviderHistoryTurn>()
  let lastActivityAt: string | null = null
  let firstAt: string | null = null
  let model: string | null = null
  let lastPrompt: string | null = null
  /** The assistant message being assembled: the CLI writes one line per content block, all with one id. */
  let message: { id: unknown; text: string[] } | null = null
  /** Questions Claude asked the person that have no answer yet, by tool-use id. */
  const asked = new Set<string>()
  /**
   * A new turn from here, started at the time of the line that starts it: the message being assembled and any
   * unanswered question belong to the one before.
   */
  const startTurn = (userText: string | null, startedAt: string | null, turnId: string | null): ProviderHistoryTurn => {
    turn = { turnId, userText, status: 'in_progress', assistantFinal: null, startedAt, endedAt: null, lastAt: startedAt }
    turns.push(turn)
    message = null
    said = []
    asked.clear()
    return turn
  }
  /**
   * The open turn; before the first prompt, one started at `at` when the window holds the whole transcript, else one
   * whose prompt was cut off, its start unknown.
   */
  const current = (at: string | null, turnId: string | null): ProviderHistoryTurn => {
    if (!turn) {
      turn = { turnId: cut ? null : turnId, userText: null, status: 'in_progress', assistantFinal: null, startedAt: cut ? null : at, endedAt: null, lastAt: at }
      turns.push(turn)
    }
    return turn
  }
  /** The turns Orbit starts itself (a rename, Stop ending the loops) are left out, each by its own policy. */
  const orbitTurns = new OrbitTurns(['rename', 'stopLoop'])
  /** The question the latest turn ended on in the desktop app's next-step box, still open. */
  const nextStep = new NextStepQuestion()
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue
    let e: Entry
    try {
      e = JSON.parse(line) as Entry
    } catch {
      continue // a line torn by a crash or a concurrent write
    }
    onEntry?.(e, index)
    lastPrompt = lastPromptOf(e) ?? lastPrompt
    if (e.isSidechain) continue
    nextStep.line(e)
    if (orbitTurns.hide(e)) continue
    const at = typeof e.timestamp === 'string' && !Number.isNaN(Date.parse(e.timestamp)) ? e.timestamp : null
    const uuid = typeof e.uuid === 'string' ? e.uuid : null
    if (at) lastActivityAt = newer(lastActivityAt, at)
    if (at && firstAt === null) firstAt = at
    // The line belongs to the turn open once it is read (a prompt to the turn it starts), whose last line it is so far.
    try {
      if (e.type === 'user') {
        for (const b of blocks(e.message?.content)) if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') asked.delete(b.tool_use_id)
        const text = promptText(e)
        // A local command's output: it ran in the CLI and Claude never answers it, so the turn that command started
        // ends here. A turn a typed prompt started, or a command Claude is answering (a skill), is Claude's to end.
        if (text === null) {
          // Cheap checks first: the line's text is read only while a slash command's turn is open.
          const last = turns.at(-1)
          if (last?.status === 'in_progress' && !answered.has(last) && LEADING_COMMAND_TAG.test(last.userText ?? '') && LOCAL_OUTPUT_RE.test(textOf(e.message?.content))) {
            Object.assign(last, { status: 'completed', endedAt: at })
          }
          continue
        }
        if (text.startsWith(INTERRUPTED_PREFIX)) {
          const t = current(at, uuid)
          if (t.status === 'in_progress') Object.assign(t, { status: 'interrupted', endedAt: at })
          asked.clear()
          continue
        }
        // A reply Orbit sent while a turn runs is read between tool calls: it joins that turn rather than starting one.
        if (orbitReplyText(e) !== null && turns.at(-1)?.status === 'in_progress') continue
        startTurn(text, at, uuid)
      } else if (e.type === 'assistant') {
        // The CLI's own messages (an API error, say) carry a placeholder model, never one the session ran on.
        const m = e.message?.model
        if (typeof m === 'string' && m && m !== SYNTHETIC_MODEL && !e.isApiErrorMessage) model = m
        // Claude working again after its turn ended, started by something other than a typed prompt (a background
        // task's report, a scheduled wake-up, a hook): a new turn, in progress, with no prompt of the person's.
        const previous = turns.at(-1)
        if (previous && previous.status !== 'in_progress' && e.message?.stop_reason !== 'end_turn' && !e.isApiErrorMessage) startTurn(null, at, uuid)
        const t = current(at, uuid)
        answered.add(t)
        said.push(e)
        const id = e.message?.id
        if (!message || message.id !== id) message = { id, text: [] }
        const text = textOf(e.message?.content)
        if (text) message.text.push(text)
        for (const b of blocks(e.message?.content)) if (b.type === 'tool_use' && b.name === ASK_TOOL && typeof b.id === 'string') asked.add(b.id)
        if (e.isApiErrorMessage) {
          Object.assign(t, { status: 'failed', assistantFinal: null, endedAt: at })
        } else if (e.message?.stop_reason === 'end_turn') {
          // A thinking block ends the turn before its text block lands; keep the text once it does.
          const final = message.text.join('\n') || t.assistantFinal
          Object.assign(t, { status: 'completed', assistantFinal: final, endedAt: at })
        }
      }
    } finally {
      const t = turns.at(-1)
      if (at && t) t.lastAt = newer(t.lastAt ?? null, at)
    }
  }
  const open = turns.at(-1)?.status === 'in_progress'
  // An unanswered AskUserQuestion holds its turn open; a next-step question waits once its turn has completed (until
  // its closing message lands the turn still runs, and a turn that failed after it asks nothing).
  const awaitingUser = (asked.size > 0 && open) || (nextStep.ask !== null && turns.at(-1)?.status === 'completed')
  let step: SessionStep | null = null
  for (let i = said.length - 1; open && !step && i >= 0; i--) step = stepOf(said[i]!)
  if (open) step = thoughtStep(step, newestThought(said))
  return { turns, lastActivityAt, lastPrompt, firstAt, lastModel: model, awaitingUser, ...(step ? { step } : {}) }
}

/**
 * The headline of the newest thinking among a turn's assistant lines (latestHeadline: its newest section's), when
 * Claude wrote no text after it: text says more than the thinking before it. Tool calls after it leave it standing.
 * Null when there is none, or when Claude returned its thinking empty (a record holds only a signature unless the CLI
 * asked for summarized thinking).
 */
function newestThought(said: Entry[]): string | null {
  for (let i = said.length - 1; i >= 0; i--) {
    const content = blocks(said[i]!.message?.content)
    for (let j = content.length - 1; j >= 0; j--) {
      const b = content[j]!
      if (b.type === 'text' && textLine(b.text)) return null
      const thought = b.type === 'thinking' ? latestHeadline(b.thinking) : null
      if (thought) return thought
    }
  }
  return null
}

/**
 * Read-only: the transcript is never written. Null when no transcript exists for the session. Only the last
 * CLAUDE_TAIL_BYTES are parsed. When the last turn's prompt lies before them, it is named by the newest
 * `last-prompt` line, looked for in the window and then further back in 2 MB steps, CLAUDE_PROMPT_SCAN_BYTES in
 * all; that line holds the CLI's display form of the prompt (whitespace collapsed, long prompts cut to 200
 * characters plus an ellipsis). With none found the prompt stays null. Background jobs still running are counted from
 * the same tail lines on a transcript's first read, then from only what was written since (see ./background), and
 * named, a running agent with its latest step (see ./jobs). While the last turn runs, its own latest step (stepOf) rides along.
 */
export async function readClaudeHistory(
  nativeRef: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProviderHistory | null> {
  if (!SESSION_ID_RE.test(nativeRef)) return null
  const path = await findTranscript(claudeProjectsDir(env), nativeRef)
  return path ? readClaudeHistoryAt(path) : null
}

/** readClaudeHistory on the transcript at `path`, already found. */
async function readClaudeHistoryAt(path: string): Promise<ProviderHistory> {
  const handle = await open(path, 'r')
  try {
    const { size } = await handle.stat()
    let start = Math.max(0, size - CLAUDE_TAIL_BYTES)
    let { lines, carry } = await readFileLines(handle, start, size, Buffer.alloc(0))
    // Background jobs: a first scan reads the tail lines parsed here (all but the last, which no newline ends yet);
    // a later one only what was written since it.
    const jobs = tailScan(path, size)
    const whole = lines.length - 1
    // The background work that finished within the window, for the agent hours: a scan of its own, from the window's
    // start, so a job counts only when both its start and its end are read.
    const ended: BackgroundSpan[] = []
    const spans: JobScan = { ...newJobScan(), ended }
    const onEntry = (e: Entry, i: number) => {
      if (i >= whole) return
      if (jobs) applyEntry(e as ScanEntry, jobs)
      applyEntry(e as ScanEntry, spans)
    }
    const { turns, lastActivityAt, lastPrompt, firstAt, lastModel: model, awaitingUser, step } = parseTranscript(lines, start > 0, onEntry)
    // A window that holds no whole line (all of it one line, cut at both ends) finishes at its start.
    const scannedTo = lines.length ? size - Buffer.byteLength(lines.at(-1)!) : start
    const started = jobs ? finishTailScan(path, scannedTo, jobs) : await resumeScan(path, handle, size)
    // The session's start is known only when the window holds the whole transcript.
    const startedAt = start === 0 ? firstAt : null
    const last = turns.at(-1)
    if (last && last.userText === null) {
      let found = lastPrompt
      const floor = Math.max(0, size - CLAUDE_PROMPT_SCAN_BYTES)
      while (found === null && start > floor) {
        const end = start
        start = Math.max(floor, end - CLAUDE_TAIL_BYTES)
        ;({ lines, carry } = await readFileLines(handle, start, end, carry))
        found = newestLastPrompt(lines)
      }
      last.userText = found === null ? null : lastPromptText(found)
    }
    // Claude's transcript stamps carry milliseconds.
    // Each running job by name, with a running agent's latest step from its own transcript.
    const named = started.length ? await describeJobs(path, started) : []
    const background = [...ended, ...runningSpans(named)]
    return {
      turns,
      lastActivityAt,
      precision: 'ms',
      startedAt,
      ...(model ? { model } : {}),
      ...(awaitingUser ? { awaitingUser } : {}),
      ...(named.length ? { jobs: named } : {}),
      ...(background.length ? { background } : {}),
      ...(step ? { step } : {}),
    }
  } finally {
    await handle.close()
  }
}

/** The running jobs that are work (a loop waiting to fire is not), as open spans with a running agent's latest step. */
const runningSpans = (jobs: readonly BackgroundJob[]): BackgroundSpan[] =>
  jobs.flatMap((j) => (j.kind === 'loop' || j.startedAt === null ? [] : [{ id: `${j.id}@${j.startedAt}`, startedAt: j.startedAt, endedAt: null, lastAt: j.activity?.at ?? null }]))

/**
 * The rest of a line cut at byte `from`: `cut` (its bytes before `from`) and what follows, read in head-sized chunks up
 * to its newline. `whole` is false when the end of the file came first (the line may still be being written; a torn
 * one then fails to parse). Null past CLAUDE_HEAD_LINE_MAX.
 */
async function finishLine(handle: FileHandle, size: number, from: number, cut: Buffer): Promise<{ line: string; whole: boolean } | null> {
  const chunks = [cut]
  let length = cut.length
  for (let at = from; at < size; ) {
    if (length >= CLAUDE_HEAD_LINE_MAX) return null
    const buf = Buffer.alloc(Math.min(CLAUDE_HEAD_BYTES, size - at))
    const { bytesRead } = await handle.read(buf, 0, buf.length, at)
    if (bytesRead === 0) break // cut shorter since its stat
    const read = buf.subarray(0, bytesRead)
    const nl = read.indexOf(NEWLINE)
    if (nl !== -1) return { line: Buffer.concat([...chunks, read.subarray(0, nl)]).toString('utf8'), whole: true }
    chunks.push(read)
    length += bytesRead
    at += bytesRead
  }
  return { line: Buffer.concat(chunks).toString('utf8'), whole: false }
}

/**
 * The head's whole lines, then (only if the caller reads on) the line the head cuts, read whole by finishLine (at the
 * end of the file, the last line without its newline). `state.final` turns false when what it yielded could still change
 * as the file grows: the head is the whole file, or the cut line reached the end of the file.
 */
async function* headLines(handle: FileHandle, size: number, state: { final: boolean }): AsyncGenerator<string> {
  const buf = Buffer.alloc(Math.min(size, CLAUDE_HEAD_BYTES))
  // A file cut shorter since its stat yields what is there, never zero-filled bytes.
  const head = buf.subarray(0, (await handle.read(buf, 0, buf.length, 0)).bytesRead)
  if (head.length < CLAUDE_HEAD_BYTES) state.final = false
  // Split as bytes, so a character cut at the head's end stays whole in the cut line.
  const lastNl = head.lastIndexOf(NEWLINE)
  yield* head.subarray(0, lastNl + 1).toString('utf8').split('\n')
  const cut = head.subarray(lastNl + 1)
  if (!cut.length) return
  const rest = await finishLine(handle, size, head.length, cut)
  if (rest && !rest.whole) state.final = false
  if (rest) yield rest.line
}

/** How much of a transcript readClaudeCwd reads at a time, from the end back. */
const CWD_CHUNK_BYTES = 64 * 1024
/**
 * readClaudeCwd passes over a line longer than this (a large tool result) unread: the lines around it name the same
 * folder, and parsing it whole on every write of an active session would cost far more.
 */
const CWD_LINE_MAX = 256 * 1024

/** A main-thread line's `cwd` (a subagent's line names the agent's own); null for any other line or one cut short. */
function mainCwdOf(line: string): string | null {
  if (!line.includes('"cwd"')) return null
  try {
    const e = JSON.parse(line) as Entry
    return !e.isSidechain && typeof e.cwd === 'string' && e.cwd ? e.cwd : null
  } catch {
    return null
  }
}

/**
 * Read-only: the folder the session at `path` works in now, the `cwd` its newest main-thread line names (it moves when
 * the session enters a worktree, or a cd lasts), read back from byte `size` through at most CLAUDE_TAIL_BYTES; null
 * when no line there names one. A line still being written does not parse, and one over CWD_LINE_MAX is not read
 * whole: both are passed over.
 */
export async function readClaudeCwd(path: string, size: number): Promise<string | null> {
  const handle = await open(path, 'r')
  try {
    const floor = Math.max(0, size - CLAUDE_TAIL_BYTES)
    let carry: Buffer = Buffer.alloc(0)
    for (let end = size; end > floor; ) {
      const start = Math.max(floor, end - CWD_CHUNK_BYTES)
      const read = await readFileLines(handle, start, end, carry)
      // A line this long is dropped as it is gathered; the head of it the next chunk ends with does not parse.
      carry = read.carry.length > CWD_LINE_MAX ? Buffer.alloc(0) : read.carry
      for (let i = read.lines.length - 1; i >= 0; i--) {
        const cwd = mainCwdOf(read.lines[i]!)
        if (cwd) return cwd
      }
      end = start
    }
    return null
  } finally {
    await handle.close()
  }
}

/** What a transcript's head says: see readClaudeHead. */
export interface ClaudeHead {
  folder: string | null
  firstMessage: string | null
  entrypoint: string | null
  startedAt: number | null
  /** The file growing cannot change this: a prompt was found, or the head and the line it cuts are complete. */
  final: boolean
}

/**
 * Read-only: where a session ran (the first `cwd` any line names), the client that started it (the first `entrypoint`,
 * such as `claude-desktop`, `cli` or `sdk-py`), its first timestamp (when it started) and its first typed prompt, from the first
 * CLAUDE_HEAD_BYTES of the transcript at `path`. When none of the head's whole lines is a prompt, the line the head
 * cuts is read whole (up to CLAUDE_HEAD_LINE_MAX): a first prompt carrying pasted images runs past the head. A prompt
 * that starts past the head, or none at all, reads as null; so does a folder no line in the head names.
 */
export async function readClaudeHead(path: string): Promise<ClaudeHead> {
  const handle = await open(path, 'r')
  try {
    const { size } = await handle.stat()
    const state = { final: true }
    let folder: string | null = null
    let entrypoint: string | null = null
    let startedAt: number | null = null
    for await (const line of headLines(handle, size, state)) {
      if (!line.trim()) continue
      let e: Entry
      try {
        e = JSON.parse(line) as Entry
      } catch {
        continue
      }
      if (folder === null && typeof e.cwd === 'string' && e.cwd) folder = e.cwd
      if (entrypoint === null && typeof e.entrypoint === 'string' && e.entrypoint) entrypoint = e.entrypoint
      if (startedAt === null && typeof e.timestamp === 'string' && !Number.isNaN(Date.parse(e.timestamp))) startedAt = Date.parse(e.timestamp)
      if (e.type !== 'user' || e.isSidechain) continue
      const text = promptText(e)
      if (text === null || !text.trim() || text.startsWith(INTERRUPTED_PREFIX)) continue
      return { folder, firstMessage: text, entrypoint, startedAt, final: true }
    }
    return { folder, firstMessage: null, entrypoint, startedAt, final: state.final }
  } finally {
    await handle.close()
  }
}

/**
 * Read-only: the background jobs a session's transcript shows still running, by liveBackgroundJobs' rule, as cheaply
 * as the background scan allows: a transcript scanned before is read only from where that scan stopped (the same
 * cached scan readClaudeHistory keeps), and only a first read parses its tail through readClaudeHistory. A running
 * agent's own transcript is read only when the session's record does not count it (a long agent writing keeps them live).
 * The session's newest write is its transcript's modification time. Empty when there is no transcript.
 */
export async function pendingClaudeJobs(nativeRef: string, env: NodeJS.ProcessEnv = process.env, now = Date.now()): Promise<BackgroundJob[]> {
  if (!SESSION_ID_RE.test(nativeRef)) return []
  const path = await findTranscript(claudeProjectsDir(env), nativeRef)
  if (!path) return []
  const handle = await open(path, 'r')
  let started: JobStart[]
  let written: string
  try {
    const { size, mtimeMs } = await handle.stat()
    written = new Date(mtimeMs).toISOString()
    if (tailScan(path, size) !== null) {
      await handle.close()
      // The transcript found above; one removed since has no jobs.
      const history = await readClaudeHistoryAt(path).catch((err: unknown) => {
        if (isMissing(err)) return null
        throw err
      })
      return liveBackgroundJobs(history?.jobs, written, now)
    }
    started = await resumeScan(path, handle, size)
  } finally {
    await handle.close().catch(() => {})
  }
  if (!started.length) return []
  const quick = started.map(({ launchId: _, ...j }): BackgroundJob => ({ ...j, activity: null }))
  const live = liveBackgroundJobs(quick, written, now)
  // The session's record answers alone only when it counts every agent too: an agent it does not may still count by its
  // own transcript's writes (a live loop beside it must not hide it), so then the jobs are described. A workflow counts
  // the same way, by its agents' transcripts.
  const agentsCounted = quick.every((j) => !writesOwnRecords(j.kind) || live.includes(j))
  return live.length && agentsCounted ? live : liveBackgroundJobs(await describeJobs(path, started), written, now)
}
