/**
 * The ChatGPT dot's endpoints as Orbit uses them (spec: docs/superpowers/specs/2026-12-07-dot-bridge-design.md,
 * Endpoints). The client implements DotApi over ChatGPT's private backend; the adapter, the dot service and the sync
 * code against this interface only, so tests run them on a fake. Every call rejects with the endpoint named when it
 * fails or answers a shape Orbit does not recognise.
 */

/**
 * Why the dot's connection stopped: it failed (its confirmations stay open, for the next connection to reconcile), the
 * dot was turned off, gone or Orbit stopped it ('off'), or another room or account took its place ('replaced').
 */
export type DotStopReason = 'failed' | 'off' | 'replaced'

/** The account's dot (`GET tbo/primary`). */
export interface DotPrimary {
  /** The dot's one conversation (`selection.messaging_room_id`). */
  roomId: string
  /** Its display name ("Pip"). */
  name: string
  /** Its profile color, as ChatGPT gives it. */
  color?: string
}

/** The dot's room (`GET messaging/rooms/{room}`): which member is the dot and which is the owner. */
export interface DotRoom {
  id: string
  /** The member id (`account_user_id`) the dot's messages carry: the member with an `aeon_id`. */
  dotMemberId: string
  /** The owner's member id, when the room lists one. */
  ownerMemberId?: string
}

/** A file or task a message carries. */
export interface DotAttachment {
  /** What it is, as ChatGPT names it (a file, a task, ...). */
  kind: string
  name?: string
  /** The delegated task's thread id, for a task. */
  threadId?: string
}

/** One message in the room. Every message has role `user`; who wrote it is `authorId` (a room member id). */
export interface DotMessage {
  id: string
  /** ISO time it was created. */
  createdAt: string
  /** ISO time it last changed, when it has (an edit, a confirmation answered). */
  updatedAt?: string
  authorId: string
  text: string
  attachments: DotAttachment[]
  /** The delegated task it reports on, when it does. */
  taskId?: string
  /** The confirmation it asks for (an elicitation), as ChatGPT sends it; inspectConfirmation reads it properly. */
  confirmation?: unknown
  /** Deleted in ChatGPT: kept so the mirror drops it. */
  deleted?: boolean
  /** The sender's own id for it, echoed back on a message Orbit (or another app) sent (`request_id`). */
  requestId?: string
}

/**
 * Which page to read: the newest (none), the one before a message id, the one after it, or the one around it (a
 * message that changed, read again); at most 32 messages.
 */
export interface DotPageQuery {
  limit?: number
  before?: string
  after?: string
  around?: string
}

/** A message to post into the room. */
export interface DotSend {
  text: string
  /** Files already uploaded to the room (upload). */
  fileIds: string[]
  /** Orbit's id for this send, also its idempotency token: a retried post never posts twice. */
  requestId: string
}

/** A file to upload to the room, up to 20 MiB. */
export interface DotUpload {
  name: string
  mime: string
  bytes: Uint8Array<ArrayBuffer>
}

/** A confirmation's state (`GET .../elicitation?inspect=true`). */
export interface DotConfirmationState {
  /** The request's fingerprint, which the answer must carry (`request_fingerprint`). */
  fingerprint: string
  /** Whether it can still be answered. */
  canRespond: boolean
  title?: string
  /** What the dot asks. */
  message: string
  /** What it shows about the action, as label and value rows ("To", "sam@example.com"). */
  details: { label: string; value: string }[]
  /**
   * What Approve sends: present only when a yes or no answers it faithfully (an empty form, or the one required yes/no
   * field ChatGPT names as the confirmation's). Absent when it asks for more, which is answered in ChatGPT.
   */
  acceptContent?: Record<string, unknown>
}

/** Where a delegated task stands, as Orbit reads it. */
export const DOT_TASK_STATUSES = ['queued', 'running', 'needs-input', 'done', 'failed', 'cancelled'] as const

/** A task the dot delegated (codex-cloud-backend `threads/{id}`). */
export interface DotTask {
  id: string
  title?: string
  status: (typeof DOT_TASK_STATUSES)[number]
  /** ISO time it last changed. */
  updatedAt: string
}

/**
 * A failure of a dot call, a sign-in, or the realtime socket: `endpoint` names what failed ("GET tbo/primary", "Codex
 * sign-in", "realtime"), `status` the HTTP status when there was one. The message says both, and never carries a token.
 * `transient`: the call never got a whole answer (no connection, a timeout, a body cut off), so trying again may work.
 */
export class DotError extends Error {
  constructor(
    readonly endpoint: string,
    reason: string,
    readonly status?: number,
    readonly transient = false,
  ) {
    super(`${endpoint}: ${reason}`)
    this.name = 'DotError'
  }
}

/**
 * Whether a failure may pass by itself: a call with no whole answer (DotError.transient), a timeout or rate limit (408,
 * 429), or ChatGPT failing (5xx). A refusal, an answer of a shape Orbit does not know, or a sign-in failure is not.
 */
export const isTransientDotError = (err: unknown): boolean =>
  err instanceof DotError && (err.transient || err.status === 408 || err.status === 429 || (err.status !== undefined && err.status >= 500))

/** The ids ChatGPT gives rooms and threads: letters, digits, dashes and underscores. Safe in a path and a file name. */
export const PLAIN_ID = /^[A-Za-z0-9_-]{1,128}$/

/** ChatGPT's dot endpoints, typed. */
export interface DotApi {
  /** The account's dot; null when it has none (404). */
  primary(): Promise<DotPrimary | null>
  room(roomId: string): Promise<DotRoom>
  /** A page of messages, oldest first within the page. */
  messages(roomId: string, q: DotPageQuery): Promise<DotMessage[]>
  /** Posts a message; answers it as the room stored it. */
  send(roomId: string, message: DotSend): Promise<DotMessage>
  /** Uploads a file to the room; answers its file id. */
  upload(roomId: string, file: DotUpload): Promise<{ fileId: string }>
  inspectConfirmation(roomId: string, messageId: string): Promise<DotConfirmationState>
  /** Answers a confirmation, once: never retried (an answer is not idempotent). `acceptContent` fills its fields. */
  answerConfirmation(roomId: string, messageId: string, fingerprint: string, decision: 'accept' | 'decline', acceptContent?: unknown): Promise<void>
  /** The realtime socket's URL (`GET celsius/ws/user`). */
  realtimeUrl(): Promise<string>
  task(threadId: string): Promise<DotTask>
}
