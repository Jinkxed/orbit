import { watch as fsWatch } from 'node:fs'
import { createConnection } from 'node:net'
import { fileLines, isFile, type UserMessage } from '../../shared/attachments'
import { joinParagraphs } from '../../shared/text'
import type { SessionHolder } from './liveness'
import { textOf } from '../providers/claude/entry'
import { bareText, ORBIT_PEER, orbitReplies } from '../providers/claude/history'
import { parseJsonObject, readLinesFrom, recordEnd } from './thread/tail'

/** How long a delivered reply has to show as a turn in the session's record before Orbit stops waiting. */
export const DELIVER_CONFIRM_MS = 30_000
/** The record is read again this often even without a write event (a watch can miss one). */
const CONFIRM_BACKSTOP_MS = 2_000
/**
 * How long a reply the CLI has queued (its enqueue line shows the text) is waited for from then: a turn takes it only
 * when the running one reaches a step's end, which can be long after DELIVER_CONFIRM_MS.
 */
export const QUEUED_CONFIRM_MS = 30 * 60_000
/** How long connecting to and writing the inbox may take. */
const POST_TIMEOUT_MS = 5_000
/** The only inbox wire protocol Orbit speaks. */
const PEER_PROTOCOL = 1

/** Why a reply could not be delivered into a live session, or was not seen to land. */
export class DeliveryError extends Error {}

/** Why a holder's inbox may not take a message from Orbit, or null when it may. */
export function inboxRefusal(h: SessionHolder | null): string | null {
  if (!h) return 'no live process holds the session'
  if (!h.verified) return 'its process could not be verified'
  if (!h.socketPath) return 'its process has no inbox'
  if (h.peerProtocol !== PEER_PROTOCOL) return `its inbox speaks protocol ${String(h.peerProtocol)}`
  if (h.kind !== 'interactive') return `its process is ${h.kind ?? 'of an unknown kind'}`
  return null
}

/**
 * The one line Orbit posts into a session's inbox: a user message from "orbit" for that session id (the receiver drops
 * it when the socket now belongs to another session), taken as the next turn. The CLI mints the message's own id (a
 * `uuid` in the line is kept only by a CLI started with --messaging-socket-path, which desktop CLIs are not), so the
 * turn is found by its sender and text instead (orbitReplies).
 */
export const inboxLine = (sessionId: string, text: string): string =>
  `${JSON.stringify({ type: 'user', message: { content: text }, from: ORBIT_PEER, session_id: sessionId, priority: 'next' })}\n`

/**
 * The text an inbox takes for a message: it accepts only text, so each attachment goes as its saved path on a line of
 * its own after the text (and a blank line), for the receiving Claude to open: the images as `Attached image: <path>`,
 * then the other files (PDFs among them) as fileLine lines, last, where the thread reads them back (parseFileLines at
 * 'end'). This is what is sent and what the record must show.
 */
export function inboxText(message: UserMessage): string {
  const imageLines = message.images.flatMap((i) => (isFile(i) ? [] : [`Attached image: ${i.path}`]))
  return joinParagraphs(message.text, [...imageLines, fileLines(message.images)].filter(Boolean).join('\n'))
}

/** Writes one line to a Unix socket and closes it; rejects when it cannot connect or write within the timeout. */
export function postToInbox(socketPath: string, line: string, timeoutMs = POST_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    const fail = (err: Error) => {
      socket.destroy()
      reject(new DeliveryError(`the inbox did not take it: ${err.message}`))
    }
    socket.setTimeout(timeoutMs, () => fail(new Error('timed out')))
    socket.once('error', fail)
    socket.once('connect', () => socket.end(line, () => resolve()))
  })
}

/** Watches one file; `onChange` on each write. Default: fs.watch. */
export type FileWatch = (path: string, onChange: () => void) => { close(): void }

const watchFile: FileWatch = (path, onChange) => {
  const w = fsWatch(path, { persistent: false }, () => onChange())
  w.on('error', () => {})
  return w
}

/**
 * Whether a reply the record holds is the one sent: the same text as sent, or, when the CLI neutralized tags or
 * markup in it, the same letters and digits.
 */
export const sameReply = (recorded: string, sent: string): boolean => recorded.trim() === sent.trim() || bareText(recorded) === bareText(sent)

/** Whether a record line is the CLI queueing `text` (an enqueue): no sender is recorded, so it confirms nothing. */
const queuedLine = (line: string, text: string): boolean => {
  const e = parseJsonObject<{ type?: unknown; operation?: unknown; content?: unknown }>(line)
  return e?.type === 'queue-operation' && e.operation === 'enqueue' && sameReply(textOf(e.content), text)
}

/**
 * Waits until the record at `path` gains, after byte `offset`, a line holding a reply from Orbit (orbitReplies, the
 * text as the CLI recorded it, never the thread view's display text) that is `text` (sameReply). Each read takes only
 * the lines appended since the last; a write wakes it (one that lands during a read has it read again at once), and it
 * reads again every CONFIRM_BACKSTOP_MS regardless. False when none shows within `timeoutMs`, or within `queuedMs` of
 * the CLI queueing its text, when that comes later (the running turn takes it only at a step's end). Read only.
 */
export async function awaitTurn(
  path: string,
  offset: number,
  text: string,
  timeoutMs: number,
  opts: { watch?: FileWatch; backstopMs?: number; queuedMs?: number } = {},
): Promise<boolean> {
  let next = offset
  let wake: () => void = () => {}
  let watch: { close(): void } | null = null
  let deadline = Date.now() + timeoutMs
  let queued = false
  // A write since the last read began. One that lands while a read is in flight wakes no one (no wait is open yet) and
  // may come after what that read took, so the record is read again at once instead of at the backstop.
  let written = false
  try {
    for (;;) {
      if (!watch) {
        try {
          watch = (opts.watch ?? watchFile)(path, () => {
            written = true
            wake()
          })
        } catch {
          watch = null // not there yet: the backstop reads again
        }
      }
      written = false
      const read = await readLinesFrom(path, next)
      if (read) {
        next = read.next
        const replies = read.lines.flatMap((line) => {
          const e = parseJsonObject<Parameters<typeof orbitReplies>[0]>(line.text)
          return e ? orbitReplies(e) : []
        })
        if (replies.some((r) => sameReply(r, text))) return true
        if (!queued && read.lines.some((line) => queuedLine(line.text, text))) {
          queued = true
          deadline = Math.max(deadline, Date.now() + (opts.queuedMs ?? QUEUED_CONFIRM_MS))
        }
      }
      const left = deadline - Date.now()
      if (left <= 0) return false
      if (written) continue
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(left, opts.backstopMs ?? CONFIRM_BACKSTOP_MS))
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  } finally {
    watch?.close()
  }
}

export interface ClaudeDeliveryDeps {
  post?: (socketPath: string, line: string) => Promise<void>
  confirmMs?: number
  /** How long a reply the CLI queued is waited for from then (QUEUED_CONFIRM_MS). */
  queuedMs?: number
  watch?: FileWatch
  backstopMs?: number
}

/** A reply posted into a live session's inbox: it is sent; `seen` settles once its record shows it, or the wait ends. */
export interface Posted {
  /** True once the session's record shows the reply; false when it did not within the timeout (it may still). */
  seen: Promise<boolean>
}

/**
 * Delivers a reply into the live Claude process that holds the session (`holder`, from the same reading that found it
 * live): one line to its inbox socket, never a second CLI resuming beside it, with the message as inboxText. Resolves
 * once the line is posted (the reply is sent), with `seen` confirming that text in the session's record
 * (`recordPath`). Rejects with DeliveryError, having sent nothing, when the holder may not take it or the inbox
 * refuses the line.
 */
export async function deliverToClaude(
  deps: ClaudeDeliveryDeps,
  holder: SessionHolder | null,
  recordPath: string | null,
  message: UserMessage,
): Promise<Posted> {
  const text = inboxText(message)
  const refusal = inboxRefusal(holder)
  if (refusal) throw new DeliveryError(refusal)
  if (!recordPath) throw new DeliveryError('the session has no record to confirm the turn in')
  const offset = await recordEnd(recordPath)
  await (deps.post ?? postToInbox)(holder!.socketPath!, inboxLine(holder!.sessionId, text))
  return { seen: awaitTurn(recordPath, offset, text, deps.confirmMs ?? DELIVER_CONFIRM_MS, deps).catch(() => false) }
}
