import type { Subagent, SubagentPage } from '../../../shared/subagents'
import type { BackgroundJob, Provider, StartedIn } from '../../../shared/types'
import type { ProviderHistory } from '../../providers/types'
import type { ExternalSession } from '../../store/external'
import type { ThreadParser, ThreadRecord } from '../thread/tail'

/** A session started outside Orbit, as its provider's own record lists it. Times are epoch ms. */
export interface OutsideSession {
  provider: Provider
  nativeRef: string
  folder: string | null
  title: string | null
  firstMessage: string
  lastActivityAt: number
  /** When the session started (epoch ms): the transcript's first timestamp, or the thread's createdAt; null when unknown. */
  startedAt?: number | null
  /** Where the session was started (a terminal or the provider's app), as its source reads it; absent: the provider's app. */
  startedIn?: StartedIn
  /**
   * Why the source says this is not a session Chad started by hand (an SDK entry point, a thread Orbit's app-server
   * created, a non-interactive source), or null. The watcher excludes on it; it is not stored.
   */
  excluded?: string | null
  /**
   * A scheduled task's run that does not wait on Chad (approval waits included); false for one that waits, which the
   * Board shows in Needs you. The watcher excludes on it.
   */
  scheduled?: boolean
  /** The native ref of the session (same provider) that started this one as its side session; null or absent: none. */
  parentRef?: string | null
}

/** What the app knows about one session: its desktop metadata plus the latest turn's summary fields. */
export interface AppState {
  /** The desktop app knows a parent exists even if its native session id is unavailable. */
  spawned?: boolean
  title: string | null
  /** The desktop app's own id for the session (local_…), which its claude://code links take; null when absent. */
  desktopSessionId: string | null
  /** When Chad last focused the session in the desktop app (epoch ms); null when never. */
  lastFocusedAt: number | null
  /** The app quit while the session waited on Chad (an approval or a question); it still does until he opens it. */
  awaitingPerson: boolean
  cwd: string | null
  /** The desktop app's id of the scheduled task this session is a run of; null when it is not one. */
  scheduledTaskId: string | null
  /** It is a scheduled task's run (scheduledTaskId is set). */
  scheduled: boolean
  /**
   * When the desktop app started the session (epoch ms): its createdAt, else the earliest turn time it records; null
   * when it records none.
   */
  startedAt: number | null
  /** A turn started after the last one ended and has not ended yet, by the app's turn times. */
  turnOpen: boolean
  /** The app's post-turn summary of the latest turn; null when it has none. */
  summary: { category: 'completed' | 'review_ready' | 'blocked' | string; needsAction: string | null; detail: string | null; turnRef: string | null } | null
  /** The app's one-line wrap-up of the latest turn; null when it has none. */
  wrapUp: string | null
  /** The native ref of the session that started this one as its side session; null when none, or it is unknown. */
  parentRef: string | null
  /**
   * A Claude process for its desktop session runs now (true) or none does (false); absent or null when unknown (not
   * a desktop session, or the process list could not be read).
   */
  hostRunning?: boolean | null
}

/** One read of a provider app's log of session names (SessionSource.appTitles). */
export interface AppTitles {
  /** By native ref, the last name the lines read gave the session. */
  titles: Map<string, string>
  /** The byte offset the next read starts from. */
  next: number
  /** Lines read that were not a naming; skipped. */
  malformed: number
}

/** What a listing needs from the scan around it: today, the app state read once per scan. */
export interface ScanContext {
  /** Absolute paths in a debounced watch event. Absent for a full listing. */
  changed?: ReadonlySet<string>
  appState?: Map<string, AppState>
  recordLookup?: SessionRecordLookup
}

export interface SessionRecordLookup {
  /** Refresh a remembered plain path when a provider reports a different head. */
  find(nativeRef: string, refresh?: boolean): Promise<string | null>
  /** Current root of records scoped to a provider home, resolved at use. */
  root?(): string
}

/** How a tracked session opens: a link to its app and the command that resumes it in a terminal, each null when it has none. */
export interface OpenWays {
  url: string | null
  resume: string | null
}

/**
 * The part of a source the board's lists take: how a session opens, built from stored ids alone. Those lists answer
 * before the launch finishes (registerIpc's early channels), when no provider's record may be read; with only this in
 * hand, a list builder that tried would not compile.
 */
export type SessionLinks = Pick<SessionSource, 'provider' | 'open'>

/** One provider's way of finding the sessions Chad starts outside Orbit, and of reading and opening them. */
export interface SessionSource {
  provider: Provider
  /** Sessions active at or after `since`, with the provider's own exclusion facts (excluded, scheduled). */
  list(since: number, ctx: ScanContext): Promise<OutsideSession[]>
  /**
   * Bumped when the listing finds sessions an older one missed: each version keeps its own cursor, so the first scan
   * under a new one lists the first-scan window again. Absent reads as 1.
   */
  listingVersion?: number
  /** The provider's cursor rule: the newest listed activity a cursor may take, given when the listing started. */
  cursorCap(listStart: number): number
  /** Folders whose writes mean this provider's sessions changed. */
  folders(): string[]
  /**
   * The provider app's own append-only log of the names it gave its sessions. Its `file()` is watched through its own
   * folder, not recursively (the rest of that folder's writes do not mean sessions changed); `read` reads it from byte
   * `from` on (0: the whole log): the last name per native ref, where the next read starts, and how many lines were
   * not a naming. Read only. Optional: a source whose app names come with its app state (AppState.title) has none.
   */
  appTitles?: { file(): string; read(from: number): Promise<AppTitles> }
  /** A bounded archive check rotates over new rows in native-ref order. Other sources receive every row, newest first. */
  archiveBatchSize?: number
  /**
   * Of these native refs, the ones Chad is done with now, as the source judges it (Codex: archived in
   * its app; Claude: a quiet scheduled run). Never an archive the app makes on its own (the Claude app archives every
   * session 48 hours after its last turn), or idle sessions leave the Board. The source caps how many it asks about.
   * `appState` is what its appState() read this scan (absent: it has none, or the read failed), for a source that judges
   * from it. Optional.
   */
  archived?(refs: string[], appState?: Map<string, AppState>): Promise<Set<string>>
  /** App-side per-session state (focus time, waiting on Chad, open link id, latest turn summary), read once per scan. Optional. */
  appState?(changed?: ReadonlySet<string>): Promise<Map<string, AppState>>
  /** The provider's record of one session, read only. */
  readHistory(nativeRef: string, through?: string | number): Promise<ProviderHistory | null>
  /** Bounded waiting-check read, only if the latest completed turn is the one requested. */
  readLatestTurn?(nativeRef: string, turnId: string, signal: AbortSignal): Promise<ProviderHistory | null>
  /**
   * The background jobs last read from a session's record, read again from their own records (a running agent's latest
   * step), without reading the session's record; read only. Optional: a provider without it keeps them as read.
   */
  refreshJobs?(nativeRef: string, jobs: readonly BackgroundJob[]): Promise<BackgroundJob[]>
  /** The file the provider records the session in (what its thread is read from and watched at), or null when none exists yet. */
  recordPath(nativeRef: string): Promise<string | null>
  /** A lazy path lookup shared by the readers of one scan pass. */
  recordLookup?(): SessionRecordLookup
  /**
   * The records the subagents of session `nativeRef` keep (Claude: beside its own record at `recordPath`; Codex: the
   * rollouts of the threads it spawned), in a stable order, never its own; read only. Their work is the session's: a
   * ticket one creates, and the tokens it uses, are the session's. Optional: a provider without it has none.
   */
  subRecords?(recordPath: string, nativeRef: string): Promise<string[]>
  /** Reads subagents for the requested session view. */
  subagents?(nativeRef: string, now: number): Promise<Subagent[]>
  subagentPage?(nativeRef: string, id: string, cursor: string | null): Promise<SubagentPage | null>
  /** A record's lines as the thread view's messages and tool calls; pure. */
  parseThread: ThreadParser
  /**
   * Reads the thread of the record at `path` itself, in place of readThreadRecord's folded windows: for a record whose
   * later lines replace earlier ones (the dot's mirror). Null when the record is gone. Absent: readThreadRecord reads it.
   */
  readRecord?(path: string): Promise<ThreadRecord | null>
  /**
   * How a tracked session opens in its app, and how to resume it in a terminal, built only from stored ids. `ofRun`: the
   * session is a run's (runOpenWays), which its app may take over by link even when it has no record of it yet.
   */
  open(session: Pick<ExternalSession, 'nativeRef' | 'desktopSessionId'> & { ofRun?: boolean }): OpenWays
}
