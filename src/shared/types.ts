import type { ListHits } from './search'
import type { ShellRun } from './shell'
import type { TerminalInfo } from './terminal'
import type { GitProgress } from './git'
import type { LinearTicket } from './tickets'
import type { StoredAttachment } from './attachments'
import type { ModelRoute } from './openrouter'
import type { ShiftLink } from './shifts'
import type { RemoteControlProvider } from './remoteControl'
import type { SessionRef, ThreadToolCall } from './thread'
import type { SlashCall } from './commands'
import type { SessionCost } from './cost'

export type { OrbitBridge } from './bridge'
export type { MobileAction, MobileState, MobileStatus } from './mobileBridge'

/** The states a status icon and label show (STATUS_LOOK): a card's, an agent's, a task's. */
export type StatusKind = 'ready' | 'working' | 'needs_you' | 'ready_to_review' | 'done'

/**
 * Why a card in Needs you waits on Chad: a tool approval, a question card, or a follow-up in text that housekeeping
 * identified in its latest answer. When several apply the most explicit wins (needsYouReason).
 */
export type NeedsYouReason = 'approval' | 'question' | 'text' | 'failed'

/** An open request the board can approve once, addressed to the same handler as its thread card. */
export interface BoardApproval {
  source: 'pending' | 'outside'
  id: string
}

/**
 * Every provider Orbit drives: the local agent CLIs, and `dot`, a ChatGPT dot reached over ChatGPT's own messaging (not
 * a CLI). Housekeeping and Tasks choose among a narrower set (their own types).
 */
export const PROVIDERS = ['claude', 'codex', 'gemini', 'copilot', 'dot'] as const
export type Provider = (typeof PROVIDERS)[number]

/** Whether a stored value names a provider. */
export const isProvider = (value: unknown): value is Provider => PROVIDERS.includes(value as Provider)

/** Providers eligible for background work such as housekeeping and Tasks. */
export const AUTOMATION_PROVIDERS = ['claude', 'codex', 'gemini'] as const
export type AutomationProvider = (typeof AUTOMATION_PROVIDERS)[number]
export const isAutomationProvider = (p: unknown): p is AutomationProvider =>
  AUTOMATION_PROVIDERS.includes(p as AutomationProvider)

/** Local CLIs available for interactive sessions, setup and Settings. */
export const CLI_PROVIDERS = [...AUTOMATION_PROVIDERS, 'copilot'] as const satisfies readonly Provider[]
export type CliProvider = (typeof CLI_PROVIDERS)[number]

/** Providers that dispatch requests over the Agent Client Protocol. */
export const isAcpProvider = (provider: Provider): boolean => provider === 'gemini' || provider === 'copilot'

export const isCliProvider = (value: unknown): value is CliProvider => CLI_PROVIDERS.includes(value as CliProvider)

/** Where a rename went: on to the session's app, or kept in Orbit only, with why (its app takes none, or has no copy). */
export type RenameReach = { orbitOnly: false } | { orbitOnly: true; why: string }

export type RunStatus = 'starting' | 'running' | 'idle' | 'completed' | 'failed' | 'interrupted'

/**
 * 'outside': sessions started outside Orbit were listed. 'todos': a follow-up or suggestion changed. 'foryou': the Tasks
 * session paused or resumed (foryou.status changed).
 */
export type ChangeEvent =
  | { kind: 'mobile' }
  | { kind: 'settings'; key: string; reviewed?: true }
  | { kind: 'trackerPermissions'; folder: string }
  /** Named outside rows stay on that list. Structural changes refresh both unless paired with a sessions event.
   * listOnly updates the lists without invalidating a transcript (e.g. a separate thread event covers it). */
  | { kind: 'outside'; outsideIds?: string[]; sourcesChanged?: boolean; pairedWithSessions?: true; listOnly?: true; seenOnly?: true }
  | { kind: 'sessionLinksMoved'; previous: string; replacement: string; neighbors: string[] }
  | { kind: 'reminders'; ids: string[] }
  | { kind: 'todos' }
  | { kind: 'foryou' }
  /** Without runIds, refresh every run. Heartbeats only change the board's activity time. */
  | { kind: 'sessions'; runIds?: string[]; heartbeatIds?: string[]; settledAgentIds?: string[] }
  /** The watched record of one session (`sessionKey`) was written. */
  /**
   * A session's record changed. When a reply Orbit held for it went out: `movedTo` is the session it continues in, and
   * `sent` the text delivered (every held message, joined as one reply).
   */
  | { kind: 'mcpProgress'; runId: string }
  | { kind: 'thread'; key: string; firstOutput?: true; movedTo?: SessionRef; sent?: string; replyError?: string }
  /** The shell commands Chad ran in a session's thread view (`!cmd`) changed. Output-only updates include just the running commands. */
  | { kind: 'shells'; key: string; shells: ShellRun[]; outputOnly?: boolean }
  /** A session's terminals changed (one opened or ended, or became busy or idle): `terminals` is them all now, by session key. */
  | { kind: 'terminals'; key: string; terminals: TerminalInfo[] }
  /** A theme file was added, edited or removed. */
  | { kind: 'themes' }
  | { kind: 'pluginCatalog' }
  | { kind: 'plugins'; source?: string }
  /** Chad's board arrangement changed: a group made, joined, left, renamed or dissolved, or a card pinned. */
  | { kind: 'board' }
  /** The packaged app's update changed: a download started or finished, or the downloaded update was dropped (failed). */
  | ({ kind: 'update' } & UpdateState)
  /** A provider's usage changed (a refresh finished, or Codex pushed a rate-limit update); usage.get() reads it. */
  | { kind: 'usage' }
  /** The models a provider's CLI lists changed (a discovery read finished); models.get() reads them. */
  | { kind: 'models' }
  /** A standing agent changed (a schedule, a run, a cloud fetch); standing.list() reads them. */
  | { kind: 'standing' }
  | { kind: 'portable'; calendar?: true; archivedId?: string; configuredId?: string; savedId?: string }
  | { kind: 'managed'; agentId?: string; handedOff?: true }
  | { kind: 'managed-preference'; agentId: string }
  | { kind: 'managed-editor'; watch: string }
  | { kind: 'managed-coverage'; agentIds: string[] }
  /** The run's composer requests changed: its managed agent request or the side session starts it proposed. */
  | { kind: 'managed-request'; runId: string }
  /** A published site changed (a session published or updated one, a ChatGPT Sites fetch); sites.list() reads them. */
  | { kind: 'sites'; accountChanged?: true }
  /** The local Sites layout changed. Group edits leave the Pins menu alone. */
  | { kind: 'siteGroups'; pinKey?: string }
  /** A provider's phone connection changed (remote control turned on or off, connected, lost); remoteControl.status() reads it. */
  | { kind: 'remoteControl'; provider: RemoteControlProvider }
  /** The ChatGPT dot's state changed (found, lost, live or polling, failed); dot.status() reads it. */
  | { kind: 'dot' }
  /** OpenRouter's key was saved or removed, or its spend read again; openrouter.status() reads it. */
  | { kind: 'openrouter' }
  /** A shift group, item or run changed (added, moved, started, an item's state, a stop); shifts.state() reads them. */
  | { kind: 'shifts' }
  /** Notifications were added, cleared or marked read; notifications.list() reads them. */
  | { kind: 'notifications' }

/** Where the packaged app's update stands. */
export interface UpdateState {
  /** The downloaded version, which the next restart installs; null until one is. */
  ready: string | null
  /** The newer version being downloaded now, until it is ready or fails; null when none is. */
  downloading: string | null
  /** Why the last download failed ("Orbit 0.1.20 did not download: ..."); null once another starts, or when none did. */
  failed: string | null
}

/** Who made a follow-up change: Chad, or the Tasks session. */
export type TodoActor = 'chad' | 'for_you'
export type TodoEventKind = 'added' | 'edited' | 'closed' | 'reopened' | 'merged' | 'dismissed'

/** Who a task is for: Chad himself (yours), an agent in a session (agent), or only a confirmation of a change (check). */
export const TODO_KINDS = ['yours', 'agent', 'check'] as const
export type TodoKind = (typeof TODO_KINDS)[number]

/** An open check as its session's card lists it: its id and text. */
export interface CheckRef {
  id: string
  text: string
}

/** A follow-up Chad will come back to: his own, or one Tasks took from a session's finished turn. */
export interface Todo {
  id: string
  text: string
  /** The day it is due, YYYY-MM-DD; null when it has none. */
  dueOn: string | null
  origin: 'manual' | 'session'
  /**
   * The session it came from, with its title, the Orbit run on it that Orbit lists as a session (opened in Orbit; null
   * when Orbit never ran it as a session of its own), and whether it opens in its app; null for a manual todo.
   */
  source: { provider: Provider; nativeRef: string; title: string | null; runId: string | null; opens: boolean } | null
  state: 'open' | 'done' | 'dismissed'
  /** Whose task it is; each kind is shown in its own place. */
  kind: TodoKind
  createdBy: TodoActor
  createdAt: string
  closedAt: string | null
  closedBy: TodoActor | null
  /** Why it was closed (the reason on its latest close event); null while open, or when the close gave none. */
  closeWhy: string | null
  /** The newest change to it, for the "by Tasks" mark and its undo. */
  lastEvent: { id: string; by: TodoActor; kind: TodoEventKind } | null
  /** The live task group it is in; null when none. */
  groupId: string | null
  /**
   * The run it was last sent to and when, and whether that run failed (then it counts as unsent: it can be sent again);
   * null when it was never sent. A stopped session stays sent.
   */
  sent: { runId: string; at: string; failed: boolean } | null
  /** The latest screen that judged its current text; null when none did (never screened, or edited since). */
  screen: TaskScreen | null
}

export interface NewTodo {
  text: string
  dueOn?: string | null
  /** Defaults to yours. */
  kind?: TodoKind
}

export type TodoPatch = Partial<Pick<NewTodo, 'text' | 'dueOn' | 'kind'>>

/** A screen's judgment of an Auto task: could an agent working alone in its folder do it now? */
export const SCREEN_VERDICTS = ['ready', 'needs_detail', 'human_only', 'not_needed'] as const
export type ScreenVerdict = (typeof SCREEN_VERDICTS)[number]

/** One screen of a task by housekeeping (task_screens). `rewrite` is a clearer text, only for needs_detail. */
export interface TaskScreen {
  id: string
  verdict: ScreenVerdict
  reason: string
  rewrite: string | null
  at: string
}

/** Tasks Chad (or Group similar) gathered to screen and send together. */
export interface TaskGroup {
  id: string
  name: string
  /** Where its tasks with no usable source folder run; null until picked. */
  folder: string | null
  /**
   * Extra folders its sends start sessions with, beside the folder: its own list once saved (even emptied), else the
   * Tasks defaults (`tasks.extraFolders`). Empty when none.
   */
  extraFolders: string[]
  /**
   * Why its list could not be read, as shown: its own saved list is damaged (GROUP_FOLDERS_DAMAGED), or it has none and
   * the Tasks defaults do not read (defaultsReadFailed). extraFolders is then empty, and its sends wait for a list.
   */
  extraFoldersError?: string
  createdBy: 'chad' | 'housekeeping'
  createdAt: string
  /** The Home group its latest send made or joined; null when none, or when that group has dissolved. */
  boardGroupId: string | null
  /** Its open tasks (sent or not): a group with none is done, and Group similar adds nothing to it. */
  openCount: number
  /** The kind of its open tasks (a group holds one kind); null while it has none. */
  kind: TodoKind | null
  /** Its tasks ever sent (open or closed, not deleted), counted in the store, not from the loaded list. */
  sentCount: number
}

/** Of the Auto tasks first screened in the last 7 days, how many were ready. */
export interface TaskPassRate {
  ready: number
  screened: number
}

/**
 * What Group similar did: the batch undoBatch reverses (null when it placed nothing), groups made, tasks placed. It
 * sorts at most the newest GROUP_SIMILAR_MAX open tasks in no group: `considered` of the `total` there were.
 */
export interface GroupSimilarResult {
  batchId: string | null
  created: number
  joined: number
  considered: number
  total: number
}

/** A task's screen as the send dialog shows it: its verdict, or why it has none ("Not screened: ..."). */
export type TaskScreenResult = TaskScreen | { error: string }

/**
 * Where a task would run if sent now: its source session's folder, the repo of its gone worktree, the group's folder,
 * or nowhere ('gone': a folder it needs no longer exists; 'none': it never had one).
 */
export type TaskFolderState = 'source' | 'worktree-root' | 'group' | 'gone' | 'none'

/** One open unsent task of a group in the send dialog's preview. */
export interface SendPreviewRow {
  todoId: string
  folder: string | null
  folderState: TaskFolderState
  /** It came from a folder that no longer exists (and is no worktree whose repo is left), so it needs the group's folder. */
  sourceGone: boolean
  /** Why where it runs cannot be told (a folder macOS refuses to read); null when it can. Only this task is affected. */
  error: string | null
}

/** The send dialog's preview: each open unsent task, and whether the group's saved folder is gone. */
export interface SendPreview {
  rows: SendPreviewRow[]
  /** The group has a saved folder that does not exist (or is no longer a folder). */
  groupFolderGone: boolean
}

/** What Screen and send sends: the ticked tasks, the ones Chad held back, the group folder and the default choice. */
export interface SendRequest {
  groupId: string
  todoIds: string[]
  held: string[]
  /** Where tasks with no usable source folder run; null: the group's own folder. */
  folder: string | null
  /** Extra folders every started session gets besides its own task's folder (absolute paths; one equal to a task's folder is dropped for that task). */
  extraFolders: string[]
  /** By task id, the screen the dialog showed for it; recorded with its send or hold (one of another task is ignored). */
  screens: Record<string, string>
  choice: { provider: Provider; model: string; effort: string | null; fast: boolean }
  permissionProfile: PermissionProfile
}

/** A send's outcome: the sessions started, the tasks refused with why, and the Home group holding them (null when none). */
export interface SendResult {
  started: { todoId: string; runId: string }[]
  failed: { todoId: string; error: string }[]
  boardGroupId: string | null
}

/** One change the Tasks session asks for; stored as a suggestion until Chad accepts it, or applied at once. */
export type ForYouOp =
  | { op: 'add'; text: string; due: string | null; from: string | null; kind: TodoKind }
  | { op: 'close'; id: string; why: string }
  | { op: 'merge'; keep: string; drop: string[] }
  | { op: 'edit'; id: string; text?: string; due?: string | null; kind?: TodoKind }

export interface TodoSuggestion {
  id: string
  op: ForYouOp
  /** The todo the op acts on; null for an add. */
  targetId: string | null
  state: 'pending' | 'accepted' | 'dismissed' | 'stale'
  createdAt: string
}

/** One step of an agent's work as a thread shows it: its last tool call (name and one-line summary), else a short line of its text. */
export interface SessionStep {
  tool: ThreadToolCall | null
  text: string | null
  /** While its turn runs: when that turn began (ISO), when known, so a card can time it; absent otherwise. */
  startedAt?: string
  /**
   * While its turn runs: what its newest thinking is about, as a headline (thoughtHeadline), when the agent thought
   * since it last wrote text; absent otherwise (no thinking, thinking the provider returned empty, or text since).
   */
  thought?: string
}

/**
 * One background job a session started and has not seen end: a subagent, a shell, or a loop (a prompt the session
 * scheduled to run again, as /loop does, run by its process between turns: a CronCreate job, or the next wakeup of a
 * loop that paces itself with ScheduleWakeup). `name` is the agent's description, else
 * the shell call's description, else its command on one line, or the loop's prompt on one line; null while nothing
 * names it (jobLabel shows a placeholder, never stored, so a later read can still name it). `activity` is a running
 * agent's latest step, read from the tail of its own transcript: its last tool call (as a thread shows one) or a short
 * line of its text, and when that transcript was last written; null for a shell, a loop, or an agent that has written
 * nothing yet.
 */
export interface BackgroundJob {
  id: string
  kind: 'agent' | 'shell' | 'loop' | 'workflow'
  name: string | null
  /** ISO time it started; null when its start was not in what was read. */
  startedAt: string | null
  activity: (SessionStep & { at: string }) | null
  /**
   * A loop's end when nothing more is recorded (ISO): a one-shot CronCreate job's due time, or a pending
   * ScheduleWakeup's wake time (each with a short grace for it to fire), else a CronCreate job's expiry.
   */
  until?: string
  /**
   * A Claude dynamic workflow's run id (`wf_…`, from the Workflow tool's launch result): its agents' transcripts are in
   * the session's `subagents/workflows/<runId>/`, where its latest step is read. Absent for every other job.
   */
  runId?: string
}

/**
 * Where a rename made in Orbit stands with the session's provider app: queued until the session is next open there,
 * being sent, or failed with why. Null when the app shows the same name, or the rename stays in Orbit (a Claude
 * session with no desktop id).
 */
export type SessionSync = { state: 'queued' | 'sending' | 'failed'; error: string | null } | null

/** A git worktree: its name and its root folder. */
export interface Worktree {
  name: string
  path: string
}

/**
 * What marking a session card done did to the git worktree it ran in. 'none': it ran in no worktree, or that worktree
 * is already gone. 'removed': the worktree and its branch are gone. 'kept': removing it would lose work, so nothing was
 * touched; the counts say what (uncommitted files, commits on no other branch or remote, processes running inside).
 */
export type WorktreeCleanup =
  | { status: 'none' }
  /**
   * `remoteLeft`: why the branch's copy on its remote was left there though it is merged, in plain words; absent when it
   * was deleted, or was never to be.
   */
  | { status: 'removed'; name: string; branch: string | null; remoteLeft?: string }
  | { status: 'kept'; name: string; branch: string | null; uncommitted: number; unsaved: number; running: number }

/** A cleanup that kept the worktree because removing it would lose work. */
export type KeptWorktree = Extract<WorktreeCleanup, { status: 'kept' }>

/** A session started outside Orbit (terminal, Claude desktop, the Codex app), as the filing list shows it. */
export interface OutsideRow {
  /** An outside session's id, or a run's id (`kind: 'run'`). */
  id: string
  /** 'outside': started outside Orbit and only observed; 'run': a run Orbit drives. */
  kind: 'outside' | 'run'
  provider: Provider
  /** The session was started by an Orbit Managed agent. */
  startedByManagedAgent?: true
  /** The route a run's model takes to its host (OpenRouter's), for its mark; absent on a provider's own models. */
  route?: ModelRoute
  /** The session's name: Chad's rename or the app's title (session_titles) first, else its own title, when it has one. */
  title: string | null
  /**
   * `title` is only its instruction's first line: a run with neither a session nor a generated title. Absent
   * when the title is a real one (the app's, a generated one, Chad's rename).
   */
  instructionTitle?: true
  /** Where Chad's rename stands with the session's app; null when there is nothing to show. */
  sync: SessionSync
  /** The first user message as one plain line, capped for showing. */
  firstMessage: string
  /** The working folder, relative to home (~) when under it; null when the record names none. */
  folder: string | null
  /** The folders it works in beside `folder`, relative to home like it; empty when none. */
  extraFolders: string[]
  /** The git worktree it was started in (its root folder relative to home like `folder`); absent when none. */
  worktree?: Worktree
  /**
   * Its folder was not read to tell whether it is in a worktree (a guarded folder Orbit holds no grant for yet): no
   * `worktree`, yet maybe in one. Marking the card done asks main (board.worktreeOf) before cleaning up.
   */
  worktreeUnchecked?: true
  /** Where the folder's code stands in git (branch and state); absent until read, and for a folder in no repository. */
  git?: GitProgress
  /** ISO time of the session's latest activity. */
  lastActivityAt: string
  /** Its record's last turn, as the watcher last read it; null until read. */
  lastTurn: 'completed' | 'in_progress' | 'interrupted' | 'failed' | null
  /** ISO time of its record's newest write; null until read. */
  recordActivityAt: string | null
  /**
   * Whether its turn's process runs now: by the process registry for Claude, by Orbit's supervisor for a run Orbit
   * drives; null when unknown (Codex sessions Orbit only observes).
   */
  processRunning: boolean | null
  /**
   * The app a click opens it in (outside.open), or null when it has none: a listed Claude session the Claude app does not
   * have. A Claude run's opens there by the link that hands it over (claudeResumeLink).
   */
  opensIn: Provider | null
  /** The command that resumes it in a terminal; null when its id is not a plain one. */
  resumeCommand: string | null
  /**
   * It waits on Chad: a tool approval open in Orbit, a question card or open request, a follow-up in text from the
   * latest turn, or Claude desktop saying it waits.
   */
  needsYou: boolean
  /** Why it waits, while needsYou and the reason is known; absent otherwise (Claude desktop's own flag names none). */
  waitingReason?: NeedsYouReason
  /** A managed agent proposal awaiting review in the native composer. */
  managedReview?: true
  /** The approval this card can answer directly, when one is available. */
  approval?: BoardApproval
  /** ISO time Chad last looked at it: focused in Claude desktop or opened from Orbit; null when never. */
  seenAt: string | null
  /** ISO time Chad marked it done (finished with it); null when he has not. */
  markedDoneAt: string | null
  /** The row id of the tracked session that started this one as a side session; null when none is tracked. */
  parentId: string | null
  /** A side session whose parent no longer has a board row. */
  unlistedParent?: true
  /**
   * The ChatGPT dot's own work (never its own row): a session its listing names as the dot's (DOT_PARENT_REF), one
   * whose id is one of the dot's tasks this launch, or one folded under the dot's row. Its updates post no line for it.
   */
  dotTask?: true
  /**
   * Its stable board key (boardKey): `provider:nativeRef`, so an outside session continued in Orbit keeps its group and
   * pin as a run; `run:<id>` for a run with no native ref yet.
   */
  cardKey: string
  /**
   * Background jobs (shells, subagents) its record shows started and not yet ended, as last read; absent or empty when
   * none. Whether they still count is liveBackgroundJobs'.
   */
  jobs?: BackgroundJob[]
  /** Linear tickets the session created, in creation order; absent when none. */
  tickets?: LinearTicket[]
  /** Open check tasks whose source is this session, in creation order; absent when none. */
  checks?: CheckRef[]
  /**
   * While its last turn runs: that turn's latest step (its newest tool call, else its newest line of text), as last
   * read from its record or, for a run Orbit drives, its events. Absent when the turn has ended or shows no step yet.
   */
  step?: SessionStep
  /** What its work would cost at API list prices, from its record's token usage; absent until read or when none. */
  cost?: SessionCost
  /** Its shift: on an item's own session, that item; on the thread an item was added from, that item; absent when none. */
  shift?: ShiftLink
}

/** Which board row: an outside session or a run Orbit drives, by id. */
export type RowRef = Pick<OutsideRow, 'kind' | 'id'>

/** A group of session cards Chad made on the board, shown as one stacked card. */
export interface BoardGroup {
  id: string
  label: string
}

/** Chad's arrangement of the board: his groups, which group each session card is in, and which cards are pinned. */
export interface BoardLayout {
  groups: BoardGroup[]
  /** A session card's key to its group's id; a card in no group is absent. */
  groupOf: Record<string, string>
  /**
   * Pins in tab order: a session's cardKey, `group:<id>`, or `child:<cardKey>` for a pin to a child thread.
   * A new pin goes last until Chad reorders it.
   */
  pinned: string[]
}

/** A tracked session matching a search (on the board or gone quiet off it): what its result line shows and opens. */
export interface SessionHit {
  /** A contiguous excerpt of the latest recorded message matching a Mac search. */
  message?: { role: 'user' | 'assistant'; snippet: string; remaining?: string[] }
  /** As its board row: an outside session's id, or a run's id (`kind: 'run'`). */
  id: string
  kind: OutsideRow['kind']
  provider: Provider
  /** As its board row (OutsideRow.route). */
  route?: ModelRoute
  /** As its card names it: its title, else its first message. */
  title: string
  /** Its working folder, relative to home (~) when under it; null when its record names none. */
  folder: string | null
  /** ISO time of its latest activity, recorded or listed. */
  activityAt: string
}

/** A search's answer: the sessions matching, best first and at most 20, and the tasks, sites and agents matching (ListHits). */
export interface SearchResults extends ListHits {
  indexingMessages?: boolean
  sessions: SessionHit[]
  /** When a kind could not be searched: which, and why. The others' results are still here. */
  error?: string
}

export const PERMISSION_PROFILES = ['auto', 'full'] as const
export type PermissionProfile = (typeof PERMISSION_PROFILES)[number]
export const isPermissionProfile = (v: unknown): v is PermissionProfile => PERMISSION_PROFILES.includes(v as PermissionProfile)

/** A single-conversation provider can acknowledge a start by continuing an existing run. */
export type SessionStartResult = Run & { continued?: true }

export interface Run {
  id: string
  provider: Provider
  model: string
  effort: string | null
  /** Started in fast mode (only ever true on a model that offers it). */
  fast: boolean
  /** For an imported Codex session, whether its speed has been reported or picked in Orbit. */
  fastKnown?: boolean
  permissionProfile: PermissionProfile
  folder: string
  /** Folders it works in beside its main one (absolute, validated in main); empty when none. */
  extraFolders: string[]
  /**
   * Orbit has decided the run's extra folders (set at its start, or changed since, even to none), rather than never
   * named any: a provider then gives the run's session exactly these, taking away any it held before.
   */
  extraFoldersSet: boolean
  /** Why its saved extra folders could not be read (RUN_FOLDERS_DAMAGED): extraFolders is empty and sends are refused. */
  extraFoldersError?: string
  nativeRef: string | null
  origin: 'orbit' | 'external'
  status: RunStatus
  error: string | null
  startedAt: string
  lastEventAt: string | null
  endedAt: string | null
  hasOutput: boolean
  outputSeenAt: string | null
  /** First 40 characters of the instruction it was started with. */
  title: string
  /** A housekeeping title for the run; generated text, null until (or unless) housekeeping wrote one. */
  generatedTitle: string | null
  /**
   * The session's own name (session_titles): Chad's rename in Orbit, or the title its app gave it. It comes before
   * generatedTitle and title wherever the run shows; null when it has none.
   */
  sessionTitle: string | null
  /** Where Chad's rename of its session stands with the provider app; null when there is nothing to show. */
  sessionSync: SessionSync
  /** Chad's Stop is under way (a Claude run waits for the turn that cancels its loops): it reads Stopping. */
  stopping?: true
  /**
   * The run's last Stop left something running it could not stop (a Codex goal whose pause was refused, so Codex may
   * start its next turn toward it): Stop stays offered, to try again, until a Stop confirms it.
   */
  stopUnfinished?: true
  /**
   * Housekeeping judged its latest completed turn to leave a follow-up in text.
   * False once a later turn ends, and never set while housekeeping is off. For a filed session Orbit only
   * observes, only its record's judgment counts (RUN_WAITS_ON_YOU_SQL). It counts only while no turn runs and the run
   * did not fail (waitsOnYou in status.ts).
   */
  waitsOnYou: boolean
  managedResult?: 'done' | 'failed'
  /**
   * The run's session as its own record shows it: a filed outside session (origin 'external'), or a Claude session
   * Orbit started. Observed (not driven) while it runs outside Orbit; driven while Orbit runs it. Null when it has no
   * row (a Codex run Orbit started, or one with no session yet).
   */
  outside: RunOutside | null
}

/** Where an outside session was started: the Claude app, the Codex app, or a CLI in a terminal. */
export type StartedIn = 'claude' | 'codex_app' | 'terminal'

/** What Orbit knows of a filed outside session it observes (and, once Chad continues it here, drives). */
export interface RunOutside {
  startedIn: StartedIn
  /**
   * Orbit drives it (started it, or Chad continued it here): Orbit's own events say what its turns do, and the watcher
   * reads its record only between them (for jobs, and a continuation elsewhere, which makes it observed again).
   */
  driven: boolean
  /** The status of the last turn in the provider's record as last read; null when the record had no turn or was not read. */
  lastTurn: 'completed' | 'in_progress' | 'interrupted' | 'failed' | null
  /** ISO time of the newest write in the record as last read; null when unknown. */
  recordActivityAt: string | null
  /** ISO time the session itself started, before it was filed; null when unknown. The run's startedAt is its filing time. */
  sessionStartedAt: string | null
  /** A Claude process holds the session now, by the process registry; null when unknown (Codex, or not yet read). */
  processRunning: boolean | null
  /**
   * Background jobs its record showed still running, as last read; empty when none, its process is known gone, or a
   * turn runs in Orbit.
   */
  jobs: BackgroundJob[]
  /** While its record's last turn runs: that turn's latest step, as last read, under the same rule as jobs; absent otherwise. */
  step?: SessionStep
}

/** Decisions that do not require a persistent grant token. */
export const APPROVAL_DECISIONS = ['accept', 'acceptForSession', 'decline'] as const
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number]

/**
 * A session start an agent proposed for review. It starts
 * once the user approves it in the composer (a click, or a typed "yes"). Shown as Orbit will start it.
 */
export interface StartProposal {
  topLevel?: boolean
  id: string
  provider: CliProvider
  /** The model as Orbit names it, such as "GPT-6.2 Astra". */
  model: string
  folder: string
  /** The start of the task the side session would get. */
  task: string
}

/** The user's answer to a pending request: a decision for an approval, chosen option labels for a question. */
export type RequestAnswer =
  | { kind: 'approval'; decision: ApprovalDecision }
  | { kind: 'approval'; decision: 'acceptAlways'; generation: string }
  | { kind: 'question'; answers: Record<string, string> }

/** What a pending-request answer did. Only the first answer to a request is delivered. */
export type DeliveryAction = 'resend' | 'dismiss'

export type AnswerResult = { ok: true } | { ok: false; reason: 'already_answered' | 'expired' | 'not_found' }

export interface PendingRequest {
  id: string
  runId: string
  providerRequestId: string
  kind: 'approval' | 'question'
  prompt: unknown
  state: 'open' | 'answered' | 'expired'
}

/** Which agent runs: the provider, its model and effort, and whether in fast mode (only on a model that offers it). */
export interface AgentChoice {
  provider: Provider
  model: string
  effort: string | null
  fast: boolean
}


/** The provider's record of a session when Orbit checked it after a restart. */
export type RecoveryRecord = 'found' | 'missing' | 'unreadable'

/**
 * What adapters emit, normalized across providers. `replayed`, on any of them: an event Orbit did not see live, stored
 * from what the provider did while Orbit was closed (a reattach's Claude keeper buffered lines or older generation's
 * output, a Codex thread's turns) or read from a session's record (the answers an observed outside session or a run
 * recovered at launch imports), so when Orbit stored it is not when it happened. The week's agent hours never end a turn
 * at such an event's time.
 */
export type NormalizedEvent = (
  | { type: 'run.started'; nativeRef: string }
  | {
      type: 'message'
      role: 'assistant' | 'user'
      text: string
      final: boolean
      /** Original Mac composer text captured by Orbit, before shell history or other context was added. */
      composerRequest?: string
      /** Images sent with a user message, as main saved them under Orbit's attachments folder. */
      images?: StoredAttachment[]
      /** Read from the provider's own record after a restart: the turn finished while Orbit was closed. */
      recovered?: true
      /** On a run's first message when it started as a fork of this Claude session (a desktop session replied to from Orbit). */
      forkedFrom?: string
      /** The Codex item it came from, so a reattach never emits an item Orbit already stored. */
      itemId?: string
      /** Said by a child the run has moved on from (an older keeper generation): stored, never applied to the run. */
      historical?: true
      /** A user message Orbit sent while a turn ran: steered or queued into it, so it began no turn of its own. */
      steer?: true
      /** A guarded worker correction must not be included in a later fresh start. */
      automaticCorrection?: true
      /** An automated send needs fresh authorization and cannot be replayed from its recorded text. */
      requiresFreshInputs?: true
      /** The slash command a user message called, as Chad typed it (Send again sends it the same way). */
      command?: SlashCall
      /**
       * The id a user message to a provider that runs nowhere on this Mac (the dot) was first posted with (its
       * idempotency token), which Send again posts with again, so a post that did land is not posted twice.
       */
      requestId?: string
    }
  /**
   * paths: the files a Write/Edit/MultiEdit/NotebookEdit call or a Codex fileChange item changes, absolute as the CLI
   * reported them. itemId: the Codex item it came from, as on a message. historical: as on a message.
   */
  | { type: 'tool.started'; name: string; summary: string; paths?: string[]; itemId?: string; historical?: true }
  /**
   * The agent thought (Claude's summarized thinking, a Codex reasoning summary, Gemini's thought): `text` is only its
   * headline (thoughtHeadline), never the thinking itself. Shown live while its turn runs; itemId and historical as on
   * a message.
   */
  | { type: 'thought'; text: string; itemId?: string; historical?: true }
  /**
   * Files a Claude subagent (an Agent call) wrote, as its Write or Edit call named them: a sign the run worked, never the
   * run's own step or log line.
   */
  | { type: 'files.written'; paths: string[] }
  | { type: 'request.opened'; providerRequestId: string; kind: 'approval' | 'question'; prompt: unknown }
  | { type: 'request.closed'; providerRequestId: string }
  /** A new Codex attachment cannot identify the previous attachment's connector approvals. Never stored. */
  | { type: 'request.connectorReset' }
  /**
   * turnId: the Codex turn it began, so a reattach knows which turns Orbit already stored. startedAt: when the provider
   * began the turn (ISO), on a start a reattach replays at launch for a turn that began while Orbit was closed (a Codex
   * thread's turn, a Claude keeper's buffered line), so the week's agent hours start the turn there and not when Orbit
   * stored it. A replayed start with no startedAt starts when Orbit stored it.
   */
  | { type: 'turn.started'; turnId?: string; startedAt?: string }
  /**
   * hadFinal: a completed turn whose final answer was stored before its end was seen (a Codex replay at reattach), so
   * the run has output as if the final answer had come live in this turn. completedAt: when the provider recorded the
   * turn's end (ISO), on an end a reattach replays at launch for a turn that finished while Orbit was closed, so the
   * week's agent hours end the turn there and not when Orbit stored it. A replayed end with no completedAt has no time
   * of its own: the turn ended at some point before the launch.
   */
  | { type: 'turn.completed'; hadFinal?: true; completedAt?: string; turnId?: string; requestId?: string; interrupted?: true }
  /** completedAt: as on turn.completed, for a failed turn's end. */
  | { type: 'run.failed'; message: string; completedAt?: string; turnId?: string; requestId?: string }
  /**
   * The run asked for fast mode and the CLI runs it at standard speed instead (usage credits off, an organization
   * that has not enabled it, a tier the account cannot use): the run is then recorded as standard speed. temporary:
   * only for now (a rate-limit cooldown, credits run out); the run stays fast and the CLI goes back to fast by itself.
   */
  | { type: 'speed.standard'; message: string; temporary?: true }
  /** A line Orbit says on the run's thread about what it did with the run (a skills wait, a reload it could not make). */
  | { type: 'notice'; message: string }
  | { type: 'heartbeat' }
  /**
   * What a Stop could not stop (Run.stopUnfinished: a goal whose pause was refused) ended by other means (the goal
   * paused, cleared or completed): Stop is no longer owed for it. Never stored.
   */
  | { type: 'stop.settled' }
  /**
   * After a restart: Orbit cannot confirm the provider received this user message; nothing is resent by itself.
   * resend says how "Send again" sends it: absent, by resuming the session; 'fresh', by starting the run anew (it
   * is the run's first message, or no provider session holds it); 'none', not at all (no session holds the earlier
   * turns it follows), so only Dismiss is offered. `messageSeq`: the recorded message it is about, which Send again sends
   * (absent only on events stored before deliveries named theirs: the run's last user message before it).
   * savedForRetry marks a confirmed unsent composer handoff. It survives later messages until explicitly resolved.
   */
  | { type: 'delivery.uncertain'; text: string; resend?: 'fresh' | 'none'; messageSeq?: number; savedForRetry?: true }
  /**
   * After a restart: the provider's record of the session as Orbit found it, stored when it is missing or
   * unreadable, and when it is found again after either.
   */
  | { type: 'recovery.record'; record: RecoveryRecord }
  /** Chad resolved an uncertain delivery (sent it again or dismissed it). */
  | { type: 'delivery.resolved'; savedMessageSeq?: number }
  /**
   * Chad continued a filed outside session in Orbit: from here Orbit drives it. model is the one it continues on;
   * defaultModel when the outside session's model was unknown and the provider's default was used.
   */
  | { type: 'external.driven'; model: string; defaultModel: boolean }
) & { replayed?: true }



