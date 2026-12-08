/**
 * The dot's room as a session Orbit shows: its mirror (mirror.ts) read as the thread view's items, and as the
 * ProviderHistory recovery reads. The mirror is append-only with a line per version of a message, so a later line can
 * replace an earlier one: its thread is read from the whole file (readDotRecord), never in readThreadRecord's folded
 * windows, which keep what they folded and would show a message twice once it changed after the fold.
 */
import { stat } from 'node:fs/promises'
import { isRecord } from '../../../shared/guards'
import { withFiles, type ParsedThread, type ThreadItem } from '../../../shared/thread'
import { exists, isMissing } from '../../fsErrors'
import { nonEmpty } from '../../outside/sources/util'
import type { SessionSource } from '../../outside/sources/types'
import type { RecordLine, ThreadRecord } from '../../outside/thread/tail'
import type { ProviderHistory } from '../types'
import { DotMirror, emptyMirror, inRoomOrder, parseMirror, readMirror, type DotMembers, type MirrorState } from './mirror'
import type { DotAttachment, DotMessage, DotTask } from './types'

/** What a message's confirmation says as the room carries it: its status and what it asks, each when it says. */
export interface ConfirmationFacts {
  status: string | null
  message: string | null
}

/** The status and question of a confirmation as a message carries it (`content.elicitation`), read loosely. */
export function confirmationFacts(raw: unknown): ConfirmationFacts {
  const c = isRecord(raw) ? raw : {}
  const params = isRecord(c['params']) ? c['params'] : {}
  return { status: nonEmpty(c['status']), message: nonEmpty(params['message'])?.trim() ?? null }
}

/**
 * Whether a message's confirmation may still be answered, as the room shows it: pending, or with no status said (then
 * only inspecting it can tell). Any other status (accepted, declined, expired, ...) is settled.
 */
export const confirmationOpen = (raw: unknown): boolean => {
  const { status } = confirmationFacts(raw)
  return status === null || status === 'pending'
}

/**
 * The tasks a message says the dot delegated, by their thread ids: its `task_id`, and its attachments of kind `thread`
 * (where ChatGPT puts them: 15 of a real room's 693 messages, probed 2026-12-07, carried one and none a `task_id`).
 */
export function taskIdsOf(m: DotMessage): string[] {
  const ids = [...(m.taskId ? [m.taskId] : []), ...m.attachments.flatMap((a) => (a.kind === 'thread' && a.threadId ? [a.threadId] : []))]
  return [...new Set(ids)]
}

/** A task's status in words, as the thread and its job say it. */
export const TASK_STATUS_WORDS: Record<DotTask['status'], string> = {
  queued: 'queued',
  running: 'running',
  'needs-input': 'needs input',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
}

/**
 * The thread's line for a task the dot started: "Started a task: <title> (<status>)", each part only once it is known
 * (the task's status is read in the background and recorded in the mirror).
 */
export function startedTaskLine(task: DotTask | undefined): string {
  const named = task?.title ? `Started a task: ${task.title}` : 'Started a task'
  return task ? `${named} (${TASK_STATUS_WORDS[task.status]})` : named
}

/** The names of the files a message carries, a file with no name as "file"; tasks are not files. */
export const fileNames = (attachments: DotAttachment[]): string[] => attachments.filter((a) => a.kind === 'file').map((a) => a.name ?? 'file')

/** A confirmation as the thread shows it: what it asks, and how it stands once settled. */
function confirmationText(raw: unknown): string {
  const { status, message } = confirmationFacts(raw)
  const asked = message ?? 'A confirmation'
  return status && status !== 'pending' ? `${asked} (${status})` : asked
}

/**
 * Whether a message is the owner's (Chad's): its author is the owner member, or, when the room names no owner, a member
 * other than the dot. Without the members recorded, none is: the mirror cannot tell.
 */
export const ownerTest = (members: DotMembers | null) => (m: DotMessage): boolean =>
  members !== null && m.authorId !== '' && (members.owner ? m.authorId === members.owner : m.authorId !== members.dot)

/**
 * The dot's mirror as thread items: the owner's messages as what Chad sent (their files as chips), the dot's as its
 * answers (markdown, files as chips by name), a confirmation's question after its message's text, a message that only
 * starts a task as a line naming the task (startedTaskLine), and a message from no member (a note ChatGPT writes into
 * the room) as a notice. Until the mirror says which member is the dot, every member's message reads as the dot's but
 * the owner's.
 */
function threadItems({ latest, members, tasks }: MirrorState): ThreadItem[] {
  const isOwner = ownerTest(members)
  const items: ThreadItem[] = []
  for (const m of inRoomOrder(latest.values())) {
    const said = [m.text, ...(m.confirmation !== undefined ? [confirmationText(m.confirmation)] : [])].filter(Boolean).join('\n\n')
    const files = fileNames(m.attachments)
    // A message carrying only a task (no text, no file) says which task it started, rather than nothing.
    const text = said || (files.length ? '' : taskIdsOf(m).map((id) => startedTaskLine(tasks.get(id))).join('\n'))
    if (!m.authorId) {
      if (text) items.push({ kind: 'notice', id: m.id, text, at: m.createdAt })
    } else if (isOwner(m)) {
      items.push({ kind: 'user', id: m.id, text, at: m.createdAt, ...withFiles(files) })
    } else if (text || files.length) {
      items.push({ kind: 'assistant', id: m.id, text, at: m.createdAt, ...withFiles(files) })
    }
  }
  return items
}

/** The mirror's lines as the thread view's items (threadItems). */
export const parseDotThread = (lines: RecordLine[]): ParsedThread => ({ items: threadItems(parseMirror(lines)), taskCalls: [] })

/** The last read of each mirror: the stat it was read at, where the next read starts, and what was read. */
const readCache = new Map<string, { size: number; mtimeMs: number; ino: number; next: number; state: MirrorState; record: ThreadRecord }>()

/**
 * Read only: the thread of the mirror at `path`, from all its lines (a later line replaces an earlier one); null when it
 * is gone. A mirror unchanged since its last read (size, mtime, inode) returns that read; one appended to since is read
 * on from where that read stopped, and only one replaced or cut short is read from its start.
 */
export async function readDotRecord(path: string): Promise<ThreadRecord | null> {
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(path)
  } catch (err) {
    if (!isMissing(err)) throw err
    readCache.delete(path)
    return null
  }
  const cached = readCache.get(path)
  if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs && cached.ino === info.ino) return cached.record
  const resume = cached && cached.ino === info.ino && info.size >= cached.next ? cached : null
  // Read on into the last read's state: reading a line twice (two reads at once) settles the same way.
  const read = await readMirror(path, resume?.state ?? emptyMirror(), resume?.next ?? 0)
  if (!read) {
    readCache.delete(path)
    return null
  }
  const record: ThreadRecord = { thread: { items: threadItems(read.state) }, tasks: null }
  // Stamped with the stat taken before the read: a write in between only makes the next call read on again.
  readCache.set(path, { size: info.size, mtimeMs: info.mtimeMs, ino: info.ino, next: read.next, state: read.state, record })
  return record
}

/** Read only: the room as recovery reads it (dotHistory), from the mirror at `path`; null when it is not there. */
export async function readDotHistory(path: string): Promise<ProviderHistory | null> {
  const read = await readMirror(path)
  return read && dotHistory(inRoomOrder(read.state.latest.values()), read.state.members)
}

/**
 * The room as recovery reads a session's record: one turn, from Chad's last message to the dot's last answer after
 * it (completed, as nothing in the room is ever mid-turn), or the dot's last message alone when Chad wrote none. It
 * never waits on a question (its confirmations are requests of their own) and has no jobs yet. Null when the room has
 * no message.
 */
export function dotHistory(messages: readonly DotMessage[], members: DotMembers | null): ProviderHistory | null {
  const last = messages.at(-1)
  if (!last) return null
  const isOwner = ownerTest(members)
  const askedAt = messages.findLastIndex(isOwner)
  const asked = askedAt >= 0 ? messages[askedAt]! : null
  const answer = messages.slice(askedAt + 1).findLast((m) => m.authorId !== '' && !isOwner(m)) ?? null
  const at = (m: DotMessage) => m.updatedAt ?? m.createdAt
  const lastActivityAt = messages.reduce((a, m) => (Date.parse(at(m)) > Date.parse(a) ? at(m) : a), at(last))
  return {
    turns: [
      {
        userText: asked?.text ?? null,
        status: 'completed',
        assistantFinal: answer?.text ?? null,
        startedAt: (asked ?? answer ?? last).createdAt,
        endedAt: (answer ?? asked ?? last).createdAt,
        lastAt: lastActivityAt,
      },
    ],
    lastActivityAt,
    precision: 'ms',
    startedAt: messages[0]!.createdAt,
    model: 'dot',
    awaitingUser: false,
  }
}

/**
 * The dot's source: its one session's record is the room's mirror, read whole (readDotRecord). It is never an outside
 * session, so nothing is listed or watched for one; nothing opens it in an app or a terminal (ChatGPT has no link to
 * the room Orbit knows of).
 */
export function dotSource(deps: { dataRoot: string; readHistory: (nativeRef: string) => Promise<ProviderHistory | null> }): SessionSource {
  return {
    provider: 'dot',
    list: async () => [],
    cursorCap: (listStart) => listStart,
    folders: () => [],
    readHistory: deps.readHistory,
    recordPath: async (ref) => {
      // The mirror's own path rule, which refuses a ref that is not a room id.
      const { path } = new DotMirror(deps.dataRoot, ref)
      return (await exists(path)) ? path : null
    },
    parseThread: (lines) => parseDotThread(lines),
    readRecord: readDotRecord,
    open: () => ({ url: null, resume: null }),
  }
}
