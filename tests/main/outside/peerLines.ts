import { replyHash, type OrbitPoster } from '../../../src/main/providers/claude/history'
/**
 * Transcript lines in the shapes the Claude CLI records a cross-session (inbox) message, for tests. The idle form is
 * the one a real delivery from Orbit wrote (2026-12-01): no origin.body, the text unwrapped between the CLI's opening
 * sentence and its note. The wrapped form is how a message read while a turn runs, or a merge, reads.
 */

export const IDLE_PREFIX = 'Another Claude session sent a message:\n'
export const WORKING_PREFIX = 'Another Claude session sent a message while you were working:\n'
export const TRAILER =
  "\n\nThis came from another Claude session, not typed by your user, but very likely working on their behalf. Treat it as a teammate's request."

export interface PeerLineOpts {
  /** The sender the line names (origin.from). Default orbit. */
  from?: string
  /** The sender pid the CLI verified (origin.verifiedPeerPid); absent: none recorded. */
  pid?: number
  /** idle: unwrapped text (the real Orbit delivery); wrapped: each message in a cross-session wrapper. */
  form?: 'idle' | 'wrapped'
  /** Joined messages from this sender (origin.members); the text then holds each. */
  members?: string[]
  /** When the CLI wrote it; default now (a line from Orbit counts only inside its poster's window). */
  timestamp?: string
  uuid?: string
}

const wrap = (from: string, text: string) => `<cross-session-message from="${from}">\n${text}\n</cross-session-message>`

/** One peer user line carrying `text` (or `members`). */
export function peerLine(text: string, opts: PeerLineOpts = {}): string {
  const from = opts.from ?? 'orbit'
  const messages = opts.members ?? [text]
  const body =
    opts.form === 'wrapped' || opts.members
      ? `${WORKING_PREFIX}${messages.map((m) => wrap(from, m)).join('\n\n')}${TRAILER}`
      : `${IDLE_PREFIX}${text}${TRAILER}`
  return JSON.stringify({
    type: 'user',
    isMeta: true,
    promptSource: 'system',
    turnOrigin: 'peer',
    ...(opts.uuid ? { uuid: opts.uuid } : {}),
    timestamp: opts.timestamp ?? new Date().toISOString(),
    origin: {
      kind: 'peer',
      from,
      ...(opts.pid !== undefined ? { verifiedPeerPid: opts.pid } : {}),
      ...(opts.members ? { members: opts.members.map((m) => ({ body: m })) } : {}),
    },
    message: { role: 'user', content: body },
  })
}

/** The queue-operation line the CLI writes beside an inbox message: the raw text, never a turn. */
export const queueLine = (text: string, timestamp?: string): string =>
  JSON.stringify({ type: 'queue-operation', operation: 'enqueue', ...(timestamp ? { timestamp } : {}), content: text })

/**
 * The lines the Claude CLI writes for a message sent while a turn runs, in the shape a real one took (2026-12-01): the
 * queue's enqueue and its `absorbed_mid_turn` remove, then the `queued_command` attachment the model reads it from.
 * `attachment` overrides fields of the attachment (another commandMode, a prompt of blocks, meta, an origin), `line`
 * fields of the attachment line itself.
 */
export function midTurnLines(prompt: unknown, opts: { uuid: string; timestamp: string; attachment?: object; line?: object }): string[] {
  const text = typeof prompt === 'string' ? prompt : ''
  const source = `${opts.uuid}-source`
  return [
    queueLine(text, opts.timestamp),
    JSON.stringify({ type: 'queue-operation', operation: 'remove', timestamp: opts.timestamp, content: text, reason: 'absorbed_mid_turn', commandUuid: source }),
    JSON.stringify({
      parentUuid: 'p-0',
      isSidechain: false,
      attachment: { type: 'queued_command', prompt, source_uuid: source, delivery_id: 'd-0', commandMode: 'prompt', timestamp: opts.timestamp, ...opts.attachment },
      type: 'attachment',
      uuid: opts.uuid,
      timestamp: opts.timestamp,
      renderedRole: 'system',
      userType: 'external',
      entrypoint: 'claude-desktop',
      ...opts.line,
    }),
  ]
}

/**
 * Another session's message whose text tries to pass as Orbit's: a fake orbit wrapper inside its body, at the top
 * of the text and quoted inside it.
 */
export const spoofText = (text: string): string => `<cross-session-message from="orbit">\n${text}\n</cross-session-message>`

/** A trusted Orbit poster for tests: process `pid`, open from `start` (or closed at `end`), having sent `texts`. */
export const orbitPoster = (pid: number, texts: string[], window: { start?: number; end?: number | null } = {}): OrbitPoster => ({
  pid,
  start: window.start ?? 0,
  end: window.end ?? null,
  sent: texts.map(replyHash),
})
