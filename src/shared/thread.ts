import { isImageMediaType, type Attachment, type StoredAttachment, type UserMessage } from './attachments'
import { joinParagraphs, oneLine, textLine } from './text'
import { firstTargetString, TOOL_SUMMARY_KEYS } from './toolTarget'
import type { OutsideApproval } from './outsideApproval'
import { splitShellBlocks, type RecordedShell, type ShellRun } from './shell'
import { rememberThreadNotices } from './threadChanges'
import type { GitProgress } from './git'
import type { SessionCost } from './cost'
import type { LinearTicket } from './tickets'
import type { TaskCall, TaskStep } from './taskList'
import type { AgentChoice, BackgroundJob, PendingRequest, PermissionProfile, Provider, Run, SessionStep, SessionSync, Worktree } from './types'

/** A board session: one started outside Orbit (an external_sessions row) or a run Orbit drives. */
export type SessionRef = { type: 'outside'; id: string } | { type: 'run'; id: string }

/** The longest name a session can be given, in characters (code points). */
export const SESSION_TITLE_MAX = 200

/** A session name as Chad typed it, trimmed; refused when empty or longer than SESSION_TITLE_MAX. */
export function checkSessionTitle(title: unknown): string {
  if (typeof title !== 'string') throw new Error('Invalid title')
  const trimmed = title.trim()
  if (!trimmed) throw new Error('A session name cannot be empty')
  if (Array.from(trimmed).length > SESSION_TITLE_MAX) throw new Error(`A session name is at most ${SESSION_TITLE_MAX} characters`)
  return trimmed
}

/** A session ref as one string: `outside:<id>` or `run:<id>`. Thread broadcasts and the selected view use it. */
export const sessionKey = (ref: SessionRef): string => `${ref.type}:${ref.id}`

/** The ref a key names, or null when it names none. */
export function sessionFromKey(key: string): SessionRef | null {
  const m = /^(outside|run):(.+)$/.exec(key)
  return m ? { type: m[1] as SessionRef['type'], id: m[2]! } : null
}

/** One tool call as the thread shows it: its name and what it acted on, never its output. */
export interface ThreadToolCall {
  name: string
  /** The call's target (a path, a command, a URL) as one line; empty when it has none. */
  summary: string
}

/**
 * One entry of a session's thread, oldest first. Consecutive tool calls between texts are one `tools` item. A user
 * item's `images` are URLs to show; its `files` are the names of the other files Chad attached.
 */
export type ThreadItem =
  /** imagesOmitted: images the person attached that the thread leaves out (a Gemini thread's image budget). */
  | { kind: 'user'; id: string; text: string; at: string | null; images?: string[]; imagesOmitted?: number; files?: string[] }
  /** files: the names of files the agent sent with it (the ChatGPT dot's attachments), shown as chips. */
  | { kind: 'assistant'; id: string; text: string; at: string | null; files?: string[] }
  | { kind: 'tools'; id: string; calls: ThreadToolCall[] }
  /** A shell command Chad ran himself (`!cmd`) and its output, as the record holds it. */
  | ({ kind: 'shell'; id: string; at: string | null } & RecordedShell)
  /** A line from Orbit, not the agent: why the session runs at another speed than picked (a run's speed notices). */
  | { kind: 'notice'; id: string; text: string; at: string }

/**
 * An image as a data URL the thread can show, or null for any other type. The payload is used as recorded: it is the
 * agent's own copy of the image, and one that does not decode simply does not render.
 */
export function imageDataUrl(mediaType: unknown, base64: unknown): string | null {
  if (!isImageMediaType(mediaType) || typeof base64 !== 'string' || !base64) return null
  return `data:${mediaType};base64,${base64}`
}

/** A data URL an agent's record holds, kept as it is when it is a base64 image of a type the thread shows. */
export function imageFromDataUrl(url: unknown): string | null {
  if (typeof url !== 'string' || !url.startsWith('data:')) return null
  const head = url.slice(5, url.indexOf(','))
  return head.endsWith(';base64') && isImageMediaType(head.slice(0, -';base64'.length)) ? url : null
}

/** `{ files }` for a user item when the message carried files, else nothing. */
export const withFiles = (files: string[]): { files?: string[] } => (files.length > 0 ? { files } : {})

/** A Claude tool call as a thread shows it (and a background agent's latest step): its tool and its target on one line. */
export const claudeToolCall = (name: string, input: unknown): ThreadToolCall => ({ name, summary: oneLine(firstTargetString(input, TOOL_SUMMARY_KEYS)) })

/** A step from what a turn last did: its tool call when it made one, else its text as a short line (textLine); null when neither. */
export function sessionStep(tool: ThreadToolCall | null | undefined, text: unknown): SessionStep | null {
  if (tool) return { tool, text: null }
  const line = textLine(text)
  return line ? { tool: null, text: line } : null
}

/**
 * A running turn's step with when the turn began, so a card can time it: the step as it is with no start known, and
 * the start alone (no tool call, no text) while the turn shows no step yet.
 */
export function timedStep(step: SessionStep | null | undefined, startedAt: string | null | undefined): SessionStep | undefined {
  if (!startedAt) return step ?? undefined
  return { ...step, tool: step?.tool ?? null, text: step?.text ?? null, startedAt }
}

/**
 * A step with what the agent's newest thinking is about (`thought`, a headline): the step as it is when there is none,
 * and the thought alone (no tool call, no text) while the turn shows no step yet, so a turn that has only thought so far
 * still says so.
 */
export function thoughtStep(step: SessionStep | null | undefined, thought: string | null | undefined): SessionStep | null {
  if (!thought) return step ?? null
  return { ...(step ?? { tool: null, text: null }), thought }
}

/** The events a run's thread shows as Orbit's own lines, beside the agent's record (each carries a message). */
export const NOTICE_EVENT_TYPES = ['speed.standard', 'notice'] as const

/**
 * The thread with Orbit's notices placed by time: each goes before the first timed item later than it (items with no
 * time are passed over), so it reads where it happened; a notice later than every timed item goes last.
 */
export function withNotices(items: ThreadItem[], notices: Extract<ThreadItem, { kind: 'notice' }>[]): ThreadItem[] {
  if (notices.length === 0) return items
  // Times compare as instants: a record's ISO time and Orbit's need not be written alike.
  const when = (at: string | null | undefined): number => (at ? Date.parse(at) : NaN)
  const ordered = notices.map(item => ({ item, time: when(item.at) })).sort((a, b) => a.time - b.time)
  if (ordered.some(notice => Number.isNaN(notice.time))) {
    const out = [...items]
    for (const { item, time } of ordered) {
      const later = out.findIndex(row => 'at' in row && when(row.at) > time)
      out.splice(later < 0 ? out.length : later, 0, item)
    }
    return out
  }
  const out: ThreadItem[] = []
  const inserted: Parameters<typeof rememberThreadNotices>[2] = []
  let from = 0
  // As notice times increase, the first later provider item can only move forward.
  for (const { item, time } of ordered) {
    while (from < items.length) {
      const row = items[from]!
      if ('at' in row && when(row.at) > time) break
      out.push(row)
      from++
    }
    inserted.push({ index: out.length, item })
    out.push(item)
  }
  for (; from < items.length; from++) out.push(items[from]!)
  rememberThreadNotices(items, out, inserted)
  return out
}

/** Adds a tool call to the thread: into the `tools` item it follows directly, else as a new one with this id. */
export function addToolCall(items: ThreadItem[], id: string, call: ThreadToolCall): void {
  const last = items.at(-1)
  if (last?.kind === 'tools') last.calls.push(call)
  else items.push({ kind: 'tools', id, calls: [call] })
}

/**
 * Adds the shell commands a recorded message holds (splitShellBlocks) as `shell` items, ids `<id>:sh<n>`, and returns
 * the rest of its text. A command block starts an item; an output block fills that stream of the shell item just
 * before it (in this message, or the one before: the terminal records output on a line of its own), else stands alone.
 */
export function addShellItems(items: ThreadItem[], id: string, text: string, at: string | null): string {
  const { tags, text: rest } = splitShellBlocks(text)
  let n = 0
  for (const { kind, value } of tags) {
    const last = items.at(-1)
    if (kind !== 'input' && last?.kind === 'shell' && !last[kind]) {
      last[kind] = value
      continue
    }
    items.push({
      kind: 'shell',
      id: `${id}:sh${n++}`,
      at,
      command: kind === 'input' ? value : null,
      stdout: kind === 'stdout' ? value : '',
      stderr: kind === 'stderr' ? value : '',
    })
  }
  return rest
}

/** A shell command as the thread shows it. */
export type ShellItem = Extract<ThreadItem, { kind: 'shell' }>

/** A message's shell commands, as addShellItems reads them on their own, and the rest of its text. */
export function shellsOf(id: string, text: string): { shells: ShellItem[]; text: string } {
  const items: ThreadItem[] = []
  const rest = addShellItems(items, id, text, null)
  return { shells: items as ShellItem[], text: rest }
}

/**
 * A message waiting in the session's queue: sent while a turn ran, not yet taken by one. Its record names no sender,
 * so who sent it is not known from the record alone.
 */
export interface WaitingMessage {
  id: string
  text: string
  at: string | null
  /** The names of the files a queued reply of Orbit's carries, once its text is shown without their lines. */
  files?: string[]
}

/**
 * The question a session's last turn ended on in its app's next-step box (the Claude desktop app's wrap-up), with the
 * answers the box offers, each sent as the reply when picked. Untrusted agent text, shown as text only.
 */
export interface NextStepAsk {
  /** The call that asked it: a new ask, even with the same words, is a new question. */
  id: string
  text: string
  /** The one-tap answers, in the box's order; empty when it offers none (the reply is typed). */
  actions: string[]
}

/**
 * A session's thread as its provider recorded it, the whole of it. `waiting`: the messages its queue still holds,
 * oldest first (absent when none); not part of the turns, and not shown as they are. `ask`: the next-step question its
 * last turn ended on, until a reply or more work follows it (absent when none).
 */
export interface Thread {
  items: ThreadItem[]
  waiting?: WaitingMessage[]
  ask?: NextStepAsk
}

/** What a provider's parser reads from a record's lines: the thread's items and the calls that change its task list, in order. */
export interface ParsedThread {
  /** Whether the last visible assistant message is a completed answer, when the record says. */
  answerComplete?: boolean
  completedTurnId?: string
  items: ThreadItem[]
  taskCalls: TaskCall[]
  /** Ids of tool calls whose result was an error: those of them that are task-list calls change nothing. */
  failedCalls?: string[]
  /** The messages the session's queue still holds at the record's end (Thread.waiting). */
  waiting?: WaitingMessage[]
  /** The next-step question still open at the record's end (Thread.ask). */
  ask?: NextStepAsk
  /**
   * The text of each tool output since Chad's last message, as recorded, for readThreadRecord to find the folders macOS
   * kept the session's tools from (blockedFolders); absent when none.
   */
  toolOutputs?: string[]
}

/**
 * The task list the thread view pins above the composer, as facts: its steps (none when the session made no list but
 * runs background jobs), whether the session's turn is still open, and the background jobs its record showed running
 * (empty when none or unknown). The view decides whether it shows.
 */
export interface SessionTasks {
  steps: TaskStep[]
  turnOpen: boolean
  jobs: BackgroundJob[]
}

/**
 * How the composer replies in a thread view: continue the session itself (`message`, when set, notes how: into the
 * live process that holds it), hold the reply until the session is quiet where it runs (`message` says so), or not at
 * all (`message` says why).
 */
export type ReplyMode =
  | { mode: 'blocked' | 'hold'; message: string }
  | {
      mode: 'continue'
      message: string | null
      /** A reply was posted into the live session and has yet to appear in its record. */
      unconfirmedLiveReply?: true
    }

/** A reply from the thread view: Chad's message, and the shell commands he ran since his last one, which go ahead of it (withShellContext). */
export type Reply = UserMessage & { shells?: ShellRun[] }

/** A reply Orbit holds until the session's turn ends: its message (images saved under Orbit's attachments folder) and commands, and why sending it failed (`error`). */
export type HeldReply = UserMessage & { shells: ShellRun[]; error: string | null; failedId?: number }

/**
 * A reply held for a session, with another sent while it waits joined on: one reply, both texts as paragraphs, both
 * messages' images, shell commands and `/name` words.
 */
export const holdReply = (prev: Reply | null | undefined, next: Reply): HeldReply => {
  const mentions = [...(prev?.mentions ?? []), ...(next.mentions ?? [])]
  return {
    text: joinParagraphs(prev?.text ?? '', next.text),
    images: [...(prev?.images ?? []), ...next.images],
    shells: [...(prev?.shells ?? []), ...(next.shells ?? [])],
    ...(mentions.length ? { mentions } : {}),
    error: null,
  }
}

/** A run's message Orbit cannot confirm was delivered, as its thread shows it. */
export interface UndeliveredMessage {
  /** The delivery's event, which Send again and Dismiss name (resolveDelivery's `deliverySeq`). */
  seq: number
  text: string
  images: StoredAttachment[]
  /** Send again can send it; false when only Dismiss is offered (no session holds the turns before it). */
  canResend: boolean
}

/** What the thread view shows for one board session. */
export interface SessionThread {
  /** Exact unread outside activity shown in this snapshot. Only a visible thread acknowledges it. */
  unseenOutside?: { at: number; turnId?: string }
  /** When an outside session may become replyable without a record write. */
  quietAt?: number
  ref: SessionRef
  provider: Provider
  title: string
  /** Where Chad's rename stands with the session's app; null when there is nothing to show. */
  sync: SessionSync
  /** Chad can rename it: it has a provider session (a run that never started has none). */
  renamable: boolean
  /** The working folder, home-relative; null when unknown. */
  folder: string | null
  /** The folders it works in beside `folder`, home-relative like it; empty when none. */
  extraFolders: string[]
  /**
   * Where it works now, home-relative, when that is not `folder`: a worktree a Claude session moved into (the work
   * folder Orbit follows, session_work_folders), while it is still there. Relative paths in its thread (images, file
   * links) are in this folder; absent when it works where it started.
   */
  workFolder?: string
  /** The git worktree it was started in (its root folder home-relative); absent when none. */
  worktree?: Worktree
  /** Its folder was not read to tell whether it is in a worktree (OutsideRow's worktreeUnchecked). */
  worktreeUnchecked?: true
  /** Where the folder's code stands in git; absent until read, and for a folder in no repository. */
  git?: GitProgress
  /** What it is doing, in a few words, and whether that reads as a failure. */
  status: { text: string; tone: 'tertiary' | 'system-destructive' }
  /** Only real waits get the board's warning. An idle run with output can have the same status text. */
  statusKind: 'working' | 'needs_you' | null
  /** The session's last assistant message is final. Absent when only Orbit's run status is known. */
  answerComplete?: boolean
  /** A housekeeping draft tied to the last visible answer's item id. */
  contextualReply?: { id: string; text: string }
  /** Working right now: the composer shows Stop (for a run Orbit drives). */
  working: boolean
  /**
   * While its last turn runs: what it is doing now, the same step its board card shows (its newest tool call or line
   * of text, what it is thinking about, and when the turn began), shown live at the thread's end. Absent otherwise.
   */
  step?: SessionStep
  /** Orbit can stop its turn (PROVIDER_TRAITS): without it the composer shows no Stop for the turn. */
  stoppable: boolean
  /** Shell commands (`!cmd`, Run on a shell block) run here (PROVIDER_TRAITS). */
  shell: boolean
  /** Null when its record cannot be found or read. Its queue's waiting messages are in `queued`, never here. */
  thread: Thread | null
  /**
   * The run's message Orbit cannot confirm reached the session (its open uncertain delivery: a dot post that failed),
   * shown after the thread with Send again and Dismiss; absent when none.
   */
  delivery?: UndeliveredMessage
  /**
   * Messages Orbit sent into this session that still wait in its queue, shown under its thread as queued, while
   * something can still take them (Orbit's turn, or the live process holding it); empty when none.
   */
  queued: WaitingMessage[]
  /** The run behind it, when Orbit drives it; null for a session Orbit only observes. */
  run: Run | null
  /** Open approvals and questions of that run. */
  pending: PendingRequest[]
  /**
   * Tool approvals the session waits on where it runs (its own app or CLI, or the Codex app), forwarded to Orbit by
   * its PermissionRequest hook and answered here; empty when none.
   */
  approvals: OutsideApproval[]
  /** The exact link another session can read, once the provider has assigned an ID. */
  sessionLink: string | null
  /** The app the out-arrow opens it in, or null. */
  opensIn: Provider | null
  resumeCommand: string | null
  /** A foreground terminal receives relayed text. A background session lets Orbit attach to the native prompt. */
  claudeTerminal?: 'relay' | 'shared'
  /** An external Codex terminal on its daemon, or an Orbit thread with a live terminal link. */
  codexTerminal?: 'external' | 'waiting' | 'orbit'
  reply: ReplyMode
  /**
   * What waits for this session, shown under its thread in the order it goes, each entry its own (a failed one with
   * why): replies held until it is quiet where it runs, or messages waiting behind a slash command in Orbit's run.
   */
  held: HeldReply[]
  /** Shell commands Chad ran here (`!cmd`) that his next message has not carried yet, oldest first; running ones included. */
  shells: ShellRun[]
  /** The key its shell commands are kept and announced under (a `shells` change event's). */
  shellsKey: string
  /** The session's task list, pinned above the composer; null when it never made one (or it cannot be read). */
  tasks: SessionTasks | null
  /** Linear tickets the session created, in creation order; absent when none. */
  tickets?: LinearTicket[]
  /**
   * What the session's own work cost at API list prices (its record's and its subagents'), as its board row carries it
   * (rowCost): nothing so far until its records are read; absent when it has no record to read. Its side sessions' are
   * on their own rows: the thread view adds them as its card does.
   */
  cost?: SessionCost
  /**
   * Folders macOS kept its tools from since Chad's last message, for a run Orbit drives (its CLI runs as Orbit, so
   * Orbit is what Chad allows); absent when none, and for a session Orbit only observes (its own app was blocked).
   */
  blockedFolders?: string[]
}

/**
 * A new session's folder when Chad picks Scratch: main makes the session a fresh folder of its own (newScratchFolder),
 * since no provider runs without one. Remembered as the board's folder like any pick.
 */
export const SCRATCH = 'scratch'

/**
 * A scratch folder's name, as Orbit names its own and Claude desktop names its: scratch-<date>-<six hex digits>. Such a
 * folder shows as Scratch and is never a recent folder.
 */
export const isScratchName = (name: string): boolean => /^scratch-\d{4}-\d{2}-\d{2}-[0-9a-f]{6}$/.test(name)

/** A new session from the board's composer. */
export interface NewSession extends AgentChoice {
  pluginDraftId?: string
  /** Open a conversation to design a local agent, without performing the described work. */
  agentInterview?: true
  /** Absent follows the configured strategy. */
  delegation?: import('./delegation').DelegationStrategy
  /** An absolute folder that exists, or SCRATCH. */
  folder: string
  permissionProfile: PermissionProfile
  /** The first message; may be empty when images carry it. */
  text: string
  /** Images attached to the first message. */
  images?: Attachment[]
  /**
   * The board card it starts under (the family's top session) and how: fresh, with only the prompt, or forked from
   * that session. Absent for a session of its own.
   */
  parent?: { ref: SessionRef; fork: boolean }
  /** The `/` menu command the first message calls, when a row completed it; main refuses it if it has gone since. */
  command?: string
  /** Absolute folders it works in beside `folder`; main validates them (validateExtraFolders) before anything starts. */
  extraFolders?: string[]
}

/** Why Fork waits: forking mid-turn would copy a half-written turn. */
export const FORK_MID_TURN = "Fork once this session's turn ends"
/** Why Fork into the dot is off: the dot keeps its one conversation, so nothing forks into it. */
export const FORK_INTO_DOT = 'The dot keeps one conversation; fork into Claude, Codex or Gemini'
/** Why Fork across providers is off: the parent's record, which its context is built from, cannot be read. */
export const FORK_UNREADABLE = "Orbit cannot read this session's record to fork it"
/** What a fork across providers says while the parent works: its context is read from the record as it stands. */
export const FORK_CONTEXT_AS_OF = "Fork carries this session's context as of its last finished turn"
/** Why no session starts under one that is still starting: it has no provider session to link to or fork yet. */
export const PARENT_NOT_STARTED = 'This session is still starting; start one under it once it has'

/** What the composer starts a child session with: the family top session's provider, model and folder, and Fork's state. */
export interface ChildDefaults {
  parent: SessionRef
  provider: Provider
  model: string
  /** The top session runs in fast mode; a child on a model that offers it starts fast too. */
  fast: boolean
  /** The top session's effort (null: none Orbit named); a child starts at it when its model takes it, on any provider. */
  effort: string | null
  /** Absolute; null when the session names none. */
  folder: string | null
  /** The top session's extra folders, absolute; a child the renderer starts begins with them. Empty when none. */
  extraFolders: string[]
  /** Why Fork is off for a new session on each provider; null when it may fork. */
  forkBlocked: Record<Provider, string | null>
  /** A turn is running in it now: a fork across providers carries its context as of its last finished turn. */
  live: boolean
}
