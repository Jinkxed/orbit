import type { UserMessage } from '../../shared/attachments'
import type { BackgroundJob, NormalizedEvent, PermissionProfile, Provider, RequestAnswer } from '../../shared/types'

export type { NormalizedEvent, Provider, RequestAnswer }

export interface RunConfig {
  runId: string
  folder: string
  model: string
  effort?: string
  /**
   * Fast mode: Claude's fastMode setting, Codex's priority service tier. Absent for a session Orbit did not start: its
   * speed is left to the app that made it (Claude: standard for this launch; Codex: the thread keeps its tier).
   */
  fast?: boolean
  permissionProfile: PermissionProfile
  nativeRef?: string
  /**
   * A new session that starts as a fork of this session of the same provider (its history carried over under the new
   * id: Claude's --fork-session, Codex's thread/fork), so the original's own record is never written. Later resumes
   * resume the fork.
   */
  forkFrom?: string
  /** 'none' runs with no tools at all (the For You session); absent means the provider's normal tools. */
  tools?: 'none'
}

/** One user turn as the provider recorded it. */
export interface ProviderHistoryTurn {
  /** The prompt; null when the record no longer shows it (outside the read window, or items not loaded). */
  userText: string | null
  status: 'completed' | 'in_progress' | 'interrupted' | 'failed'
  /** The final assistant answer of a completed turn; null otherwise. */
  assistantFinal: string | null
  /** ISO time the turn ended; null while it has no recorded end. */
  endedAt: string | null
}

/** A provider's own record of a session, oldest turn first. */
/** The longest a provider history read may take at launch before the run is left interrupted (retried next launch). */
export const HISTORY_READ_TIMEOUT_MS = 10_000

export interface ProviderHistory {
  turns: ProviderHistoryTurn[]
  /** ISO time of the newest activity anywhere in the record; null when it has none. */
  lastActivityAt: string | null
  /**
   * How finely the record keeps its times: 'ms', or 's' for whole seconds (Codex), which recovery compares at second
   * granularity.
   */
  precision: 'ms' | 's'
  /** ISO time the session started, when the record shows it; absent or null when it does not. */
  startedAt?: string | null
  /** The model the session last ran on, when the record shows it; absent when it does not. */
  model?: string
  /** The last turn is waiting on a question the agent asked the person (Claude's AskUserQuestion, unanswered). */
  awaitingUser?: boolean
  /**
   * The background jobs (shells, subagents) the session started and has not seen end, as of its newest whole line, a
   * running agent with its latest step (Claude only); absent when none, or for providers that do not record them.
   */
  jobs?: BackgroundJob[]
  /**
   * The last turn reads interrupted here but is still open in another process (a Codex thread the Codex app runs).
   * Recovery keeps the status as read; watching outside sessions treats such a turn as in progress.
   */
  openElsewhere?: boolean
}

/** What Orbit stored about a run's last turn: its last user message, and whether anything was stored after it. */
export interface StoredTurn {
  /** The full text the agent received with the last user message; null when the run has none. */
  lastUserText: string | null
  /** ISO time Orbit stored that message (before sending it). */
  lastUserAt: string | null
  /** Any event was stored after that message. */
  hasLaterEvent: boolean
  /** That message is the run's first user message. */
  isFirst: boolean
}

/** An adapter's own process for a run's session (ProviderAdapter.hold). */
export interface AdapterHold {
  live: boolean
  /** When its last process for the run ended (epoch ms); null when none did this launch. */
  goneAt: number | null
}

export interface ProviderAdapter {
  readonly provider: Provider
  /** Starts a session with its first message (its images as saved under Orbit's attachments folder). */
  start(cfg: RunConfig, firstMessage: UserMessage): Promise<{ nativeRef: string }>
  /** Sends a message (its images as saved under Orbit's attachments folder); steers or queues if mid-turn. */
  send(runId: string, message: UserMessage): Promise<void>
  /**
   * Idempotent: an adapter MUST no-op when it already holds a live session for cfg.runId
   * (for example after interrupt(), when the CLI process is still alive).
   */
  resume(cfg: RunConfig & { nativeRef: string }): Promise<void>
  interrupt(runId: string): Promise<void>
  answer(runId: string, providerRequestId: string, answer: RequestAnswer): Promise<void>
  stop(runId: string): Promise<void>
  onEvent(cb: (runId: string, e: NormalizedEvent) => void): () => void
  /**
   * Read-only: the provider's own record of the session nativeRef, for recovery after a restart. Null when no
   * record exists; throws when a record may exist but cannot be read.
   */
  readHistory(nativeRef: string): Promise<ProviderHistory | null>
  /**
   * Whether a process of the adapter's holds the run's session now. Absent: the adapter cannot tell, and Orbit never
   * reads its sessions as continued elsewhere.
   */
  hold?(runId: string): AdapterHold
  /** The installed CLI's version ("2.1.319"); null when it is not found or does not read. Absent: not tracked. */
  cliVersion?(): Promise<string | null>
  /**
   * Another process holds the run's session now: the adapter's idle process for it writes nothing more and is stopped
   * once the background jobs it started have ended. A no-op when it holds none. Absent: nothing to release.
   */
  releaseWhenIdle?(runId: string): void
  /**
   * Chad changed the run's speed mid-session: the session's next messages run at it as soon as the CLI can (Codex: the
   * next turn; Claude: once its child can be relaunched without cutting a turn or job short). A no-op when no session
   * is live: the next launch reads the run's speed. Absent: speed is fixed for the session.
   */
  setFast?(runId: string, fast: boolean): void
  /**
   * Retires a session the provider lists in its own app, so it leaves that list (Codex: thread/archive). Absent when
   * the provider has no such list to tidy (Claude), and a retired session is then left as is.
   */
  archive?(nativeRef: string): Promise<void>
}

/**
 * The provider no longer holds this request: it resolved it, the turn ended, or the process restarted. An answer
 * can never be delivered, so the caller expires the request instead of offering it again.
 */
export class RequestGoneError extends Error {
  override readonly name = 'RequestGoneError'
}

/** How the Codex app-server refuses a thread another process (the Codex app) holds open. */
export const WRITER_HELD_RE = /already has an active writer/

/**
 * The provider refused to resume or write to a session another process holds open (the Codex app has the thread).
 * The message is the provider's own, so a failure recorded on a run still reads as this one (WRITER_HELD_RE).
 */
export class WriterHeldError extends Error {
  override readonly name = 'WriterHeldError'
}
