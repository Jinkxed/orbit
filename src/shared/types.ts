import type { Subagent, SubagentPage } from './subagents'
import type { PluginSurfaceBridge } from './plugins/surface'
import type { PluginSettingsBridge } from './plugins/install'
import type { ListHits } from './search'
import type { ShellRun, Activities, Preview } from './shell'
import type { TerminalInfo, TerminalKind, TerminalMenuAction } from './terminal'
import type { FileListing } from './files'
import type { GitProgress } from './git'
import type { LinearTicket } from './tickets'
import type { Attachment, StoredAttachment } from './attachments'
import type { ApprovalHookInfo, HookProvider } from './approvalHook'
import type { StorageKind, StorageLocation } from './storage'
import type { DotStatus } from './dot'
import type { ModelRoute, OpenRouterStatus } from './openrouter'
import type { NewShiftItem, ShiftGroup, ShiftItem, ShiftItemPatch, ShiftLink, ShiftRun, ShiftsState } from './shifts'
import type { RemoteControlDevices, RemoteControlPairing, RemoteControlProvider, RemoteControlStatus } from './remoteControl'
import type { OutsideApprovalAnswer, OutsideApprovalResult } from './outsideApproval'
import type { ThreadUpdate } from './threadUpdates'
import type { ChildDefaults, NewSession, SessionRef, SessionThread, ThreadToolCall } from './thread'
import type { VoiceBridge } from './voice'
import type { ThemeFiles, WindowGround } from './themes'
import type { CollectionSite } from './siteCollections'
import type { SiteList } from './sites'
import type { SiteGroup, SiteLayout } from './siteGroups'
import type { StandingList } from './standing'
import type { AgentActionResult, AgentAuth, AgentDetection, UpdatableProvider } from './agents'
import type { CommandListing, CommandTarget, SlashCall } from './commands'
import type { UsageSnapshot } from './usage'
import type { DiscoveredModels } from './models'
import type { WeekHours } from './schedule'
import type { SessionCost } from './cost'
import type { OrbitNotification, ReleaseNotes, ShownThrough } from './notifications'
import type { SettingKey, WindowSettingKey } from './settingKeys'

/** The states a status icon and label show (STATUS_LOOK): a card's, an agent's, a task's. */
export type StatusKind = 'ready' | 'working' | 'needs_you' | 'ready_to_review' | 'done'

/**
 * Why a card in Needs you waits on Chad: a tool approval, a question card, or a follow-up in text that housekeeping
 * identified in its latest answer. When several apply the most explicit wins (needsYouReason).
 */
export type NeedsYouReason = 'approval' | 'question' | 'text'

/** An open request the board can approve once, addressed to the same handler as its thread card. */
export interface BoardApproval {
  source: 'pending' | 'outside'
  id: string
}

/**
 * Every provider Orbit drives: the three agent CLIs, and `dot`, a ChatGPT dot reached over ChatGPT's own messaging (not
 * a CLI). Housekeeping and Tasks choose among a narrower set (their own types).
 */
export const PROVIDERS = ['claude', 'codex', 'gemini', 'dot'] as const
export type Provider = (typeof PROVIDERS)[number]

/** Whether a stored value names a provider. */
export const isProvider = (value: unknown): value is Provider => PROVIDERS.includes(value as Provider)

/**
 * The providers that are agent CLIs on this Mac: what detection looks for, setup offers, and the default agent, the
 * host filter and Settings > Providers choose among. The dot is never one of them.
 */
export const CLI_PROVIDERS = ['claude', 'codex', 'gemini'] as const satisfies readonly Provider[]
export type CliProvider = (typeof CLI_PROVIDERS)[number]

/** Whether a stored value names an agent CLI. */
export const isCliProvider = (value: unknown): value is CliProvider => CLI_PROVIDERS.includes(value as CliProvider)

/** Where a rename went: on to the session's app, or kept in Orbit only, with why (its app takes none, or has no copy). */
export type RenameReach = { orbitOnly: false } | { orbitOnly: true; why: string }

// Pairing material stays in the Mac helper. The renderer only sees the grant's state.
export type MobileState = 'unavailable' | 'off' | 'pairing' | 'restoring' | 'offline' | 'home' | 'session'
// retrying: a restoring connection waiting to try again by itself after the phone helper stopped; Reconnect tries now.
export interface MobileStatus { state: MobileState; revision: number; interactive?: boolean; workEnabled?: boolean; retrying?: boolean }
export type MobileAction = 'enableControls' | 'disableControls' | 'pair' | 'cancel' | 'reconnect' | 'revoke'

export type RunStatus = 'starting' | 'running' | 'idle' | 'completed' | 'failed' | 'interrupted'

/**
 * 'outside': sessions started outside Orbit were listed. 'todos': a follow-up or suggestion changed. 'foryou': the Tasks
 * session paused or resumed (foryou.status changed).
 */
export type ChangeEvent =
  | { kind: 'mobile' }
  | { kind: 'settings'; key: string }
  /** Named outside rows stay on that list. Structural changes refresh both unless paired with a sessions event.
   * listOnly updates the lists without invalidating a transcript (e.g. a separate thread event covers it). */
  | { kind: 'outside'; outsideIds?: string[]; sourcesChanged?: boolean; pairedWithSessions?: true; listOnly?: true }
  | { kind: 'todos' }
  | { kind: 'foryou' }
  /** Without runIds, refresh every run. Heartbeats only change the board's activity time. */
  | { kind: 'sessions'; runIds?: string[]; heartbeatIds?: string[]; settledAgentIds?: string[] }
  /** The watched record of one session (`sessionKey`) was written. */
  /**
   * A session's record changed. When a reply Orbit held for it went out: `movedTo` is the session it continues in, and
   * `sent` the text delivered (every held message, joined as one reply).
   */
  | { kind: 'thread'; key: string; movedTo?: SessionRef; sent?: string; replyError?: string }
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
  | { kind: 'portable'; archivedId?: string }
  | { kind: 'managed'; agentId?: string }
  | { kind: 'managed-coverage'; agentIds: string[] }
  /** The run's composer requests changed: its managed agent request or the side session starts it proposed. */
  | { kind: 'managed-request'; runId: string }
  /** A published site changed (a session published or updated one, a ChatGPT Sites fetch); sites.list() reads them. */
  | { kind: 'sites' }
  /** Chad's groups of sites changed (sites.layout); the list itself did not. */
  | { kind: 'siteGroups' }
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

/** The typed surface preload exposes as window.orbit. */
export interface OrbitBridge {
  tracker?: import('./trackerPermissions').TrackerBridge
  portable?: import('./portableAgents').PortableBridge
  /** A packaged copy running from Applications, not from the disk image. */
  readonly inApplications: boolean
  screenshots: {
    hasClipboardImage(): Promise<boolean>
    /** The current clipboard image as PNG. */
    read(): Promise<ArrayBuffer>
    /** The last screenshot saved to the Desktop, or null if the Desktop chooser was canceled. */
    last(): Promise<ArrayBuffer | null>
  }
  plugins: PluginSettingsBridge
  pluginSurface: PluginSurfaceBridge
  commands: {
    list(target: CommandTarget, refreshPlugins?: boolean): Promise<CommandListing>
  }
  /**
   * The `@` menu's files: the target's working folder, relative paths (none when its folder is not known), then its
   * extra folders' (a session's own, or `extraFolders` for a new session's target), absolute.
   */
  files: {
    list(target: CommandTarget, extraFolders?: string[]): Promise<FileListing>
  }
  pending: {
    /** Delivers the answer once; a second answer to the same request resolves {ok:false, reason:'already_answered'}. */
    answer(pendingId: string, answer: RequestAnswer): Promise<AnswerResult>
  }
  runs: {
    /** Sends to an existing run, with any attached images; mid-turn messages steer or queue on the same process. */
    /** `command`: the `/` menu command the text calls, when a row completed it; main refuses it if it has gone since. */
    continue(runId: string, text: string, images?: Attachment[], command?: string): Promise<void>
    interrupt(runId: string): Promise<void>
    /** Turns fast mode on or off for the next messages of a run Orbit drives on a model that offers it. */
    setFast(runId: string, fast: boolean): Promise<void>
    /** Sets the effort of the next messages of a run Orbit drives (one of effortsFor(model)). */
    setEffort(runId: string, effort: string): Promise<void>
    /**
     * Switches the next messages of a run Orbit drives to another model of its provider (one of
     * switchableModels(run)). Its effort and speed follow (choiceForModel): a level or Fast the new model lacks resets.
     */
    setModel(runId: string, model: string): Promise<void>
    /**
     * Chad's choice on the run's open uncertain delivery: 'resend' sends it again once, 'dismiss' only records it.
     * `deliverySeq`, the delivery event's sequence number the choice was made on: another open now is left alone.
     * { ok: false } when nothing is open (already resolved), or another is.
     */
    resolveDelivery(runId: string, action: DeliveryAction, deliverySeq?: number): Promise<{ ok: boolean }>
    /** Records that the run's final output was seen. No-op without unseen output. */
    markSeen(runId: string): Promise<void>
    /** The side session starts run `runId`'s agent proposed and the user has yet to approve, oldest first. */
    proposals(runId: string): Promise<StartProposal[]>
    /** Approves or dismisses one; false when it already ended (answered, cancelled with its turn, or expired). */
    answerProposal(runId: string, id: string, accept: boolean): Promise<boolean>
  }
  /** Orbit's settings by key (settingKeys.ts): any key Orbit knows reads; only a window key writes. */
  settings: {
    get(key: SettingKey): Promise<string | null>
    set(key: WindowSettingKey, value: string): Promise<void>
  }
  agents: {
    /**
     * Which agent CLIs are installed (the launch detection, cached; `fresh` runs it again, for setup's Check again),
     * and the preferred agent as stored after it.
     */
    detect(fresh?: boolean): Promise<AgentDetection>
    /**
     * Installs an agent CLI from Orbit (Codex: the ChatGPT app, whose bundled CLI Orbit runs), then detects again. One
     * per provider at a time: a second call joins the first. Fails with the end of the installer's output.
     */
    install(provider: CliProvider): Promise<AgentActionResult>
    /**
     * Updates an installed agent CLI by its own `update` command (Claude Code and Antigravity; Codex updates with the
     * ChatGPT app). One per provider at a time: a second call joins the first. Fails with the end of what it printed.
     */
    update(provider: UpdatableProvider): Promise<AgentActionResult>
    /**
     * Whether Claude Code says it is signed in, the only sign-in Orbit shows (Codex and Antigravity sign in on their
     * own). Read once and kept until a sign-in or a fresh detection.
     */
    claudeAuth(): Promise<AgentAuth>
    /** Signs Claude Code in (`claude auth login`, in the browser), answered when it ends. */
    claudeSignIn(): Promise<AgentActionResult>
    /**
     * Stops the provider's install, update or sign-in under way: its processes are killed, it answers ok false with its
     * output and "Stopped", and the next one starts afresh.
     */
    stop(provider: CliProvider): Promise<void>
  }
  themes: {
    /** The theme files in ORBIT_HOME/themes, checked: their themes, and every rejected file with why. */
    list(): Promise<ThemeFiles>
    /** The page's ground as drawn (light or dark, background), for the native chrome and the next launch's window. */
    setGround(ground: WindowGround): Promise<void>
  }
  approvalHook: {
    /**
     * A provider's approval hook in its user settings (Claude's settings.json, Codex's hooks.json, 'needs_trust' until
     * Codex trusts it) as it is now; null when this launch does not manage it (ORBIT_HOME overridden).
     */
    status(provider: HookProvider): Promise<ApprovalHookInfo | null>
    /**
     * Turns a provider's hook on or off: installs or removes Orbit's entries there, then saves the setting (not saved
     * when that fails). Resolves to the hook as it now is, or null when this launch does not manage it.
     */
    set(provider: HookProvider, on: boolean): Promise<ApprovalHookInfo | null>
  }
  /** Orbit Home pairing on this Mac, separate from providers’ own phone connections. */
  mobile: {
    status(): Promise<MobileStatus>
    act(action: MobileAction, revision: number): Promise<void>
  }
  /** Chrome for sessions (Settings > Providers): each provider's setting is CHROME_KEYS in `settings`. */
  chrome: {
    /** Whether Google Chrome is installed, so sessions can be started with it. */
    installed(): Promise<boolean>
  }
  /**
   * Sessions reachable from the phone through each provider's own app (Settings > Providers): each provider's setting is
   * REMOTE_CONTROL_KEYS in `settings`, off unless turned on.
   */
  remoteControl: {
    /** Where the provider's phone connection stands now. */
    status(provider: RemoteControlProvider): Promise<RemoteControlStatus>
    /** Codex only: the phones paired with this Mac's Codex; null when Codex is not installed or cannot say. */
    devices(): Promise<RemoteControlDevices | null>
    /** Codex only: a new short-lived pairing code for the ChatGPT app; rejects with why when Codex cannot make one. */
    pair(): Promise<RemoteControlPairing>
  }
  /** The ChatGPT dot (experimental): whether it is on, found and live. */
  dot: {
    /** Where the dot stands now. */
    status(): Promise<DotStatus>
    /** Looks the dot up again (after a sign-in or a failure) and answers where it stands then. */
    refresh(): Promise<DotStatus>
  }
  /**
   * OpenRouter's key and spend (Settings > Providers). The key goes in and never comes back out: the window only ever
   * learns where it comes from (OpenRouterStatus.source).
   */
  openrouter: {
    /** Where OpenRouter stands now, as last read. */
    status(): Promise<OpenRouterStatus>
    /** Reads the key's spend again from OpenRouter and answers where it stands then. */
    refresh(): Promise<OpenRouterStatus>
    /**
     * Checks the key with OpenRouter, then saves it in the macOS Keychain; rejects with why, saving nothing, when it does
     * not look like a key or OpenRouter refuses it.
     */
    saveKey(key: string): Promise<OpenRouterStatus>
    /** Removes the saved key; OPENROUTER_API_KEY from the shell, when set, is used again. */
    removeKey(): Promise<OpenRouterStatus>
  }
  /** Shifts: work queued in groups and run later as ordinary sessions (the `shifts` change event). */
  shifts: {
    /** The groups with their items, the Queued items, the running and past runs, and when Night shift next starts. */
    state(): Promise<ShiftsState>
    /** One run by its id, recent or not; null when there is none. */
    run(shiftRunId: string): Promise<ShiftRun | null>
    /** Adds an item (to Night shift, a custom group, or Queued). Rejects with why when it is not valid. */
    add(item: NewShiftItem): Promise<ShiftItem>
    /** Edits an item still waiting in a group or Queued. Rejects with why when the edit is not valid. */
    update(itemId: string, patch: ShiftItemPatch): Promise<void>
    /** Takes an item out for good, from a group or Queued. */
    remove(itemId: string): Promise<void>
    /** Moves an item to a group, or to Queued (null); an empty custom group it leaves goes away. */
    move(itemId: string, groupId: string | null): Promise<void>
    /** Makes a custom group of items (an item dropped on another): they leave the groups they were in. */
    group(name: string, itemIds: string[]): Promise<ShiftGroup>
    /** Renames a custom group. */
    rename(groupId: string, name: string): Promise<void>
    /** Starts a group now: its items become a run. Rejects with why (an empty group, one already running). */
    start(groupId: string): Promise<ShiftRun>
    /** Stops a run: working sessions are stopped, what has not started is not started. */
    stop(shiftRunId: string): Promise<void>
  }
  /** Where session history lives on this Mac (Settings > Export). */
  storage: {
    /** Claude Code's transcripts, Codex's rollouts and Orbit's data root, as this launch resolves them. */
    locations(): Promise<StorageLocation[]>
    /** Opens one of those folders in Finder; rejects with why when it cannot (one that does not exist yet). */
    reveal(kind: StorageKind): Promise<void>
  }
  /** Tool approvals that sessions Orbit does not drive wait on, as their thread view shows them (SessionThread.approvals). */
  approvals: {
    /**
     * Sends the answer to the waiting hook once; {ok:false, reason:'gone'} when it no longer waits. `sawFull`: Chad
     * opened the whole input; an allow of a cut input without it is refused ('not_shown').
     */
    answer(approvalId: string, answer: OutsideApprovalAnswer, sawFull?: boolean): Promise<OutsideApprovalResult>
    /** The whole input of a request whose preview is cut (Show full input); null when it no longer waits or has none. */
    full(approvalId: string): Promise<string | null>
  }
  outside: {
    /** Sessions started outside Orbit awaiting Chad (not filed, not dismissed), newest activity first. */
    list(outsideIds?: string[]): Promise<OutsideRow[]>
    /** Hides the session for good: a rescan never shows it again. */
    dismiss(id: string): Promise<void>
    /** Marks a tracked session done (to Previous work), or not done. */
    setDone(id: string, done: boolean): Promise<void>
    /** Opens the session in the app it lives in (Claude desktop, the Codex app); rejects when it has none. */
    open(id: string): Promise<void>
    /** Looks for new outside sessions now. */
    scan(): Promise<void>
  }
  board: {
    /** Mark the chosen sessions done together, including their checks. */
    markDone(refs: SessionRef[]): Promise<void>
    /** Chad's groups (not dissolved) and pinned cards. */
    layout(): Promise<BoardLayout>
    /** Makes a group of these session cards (at least two keys), moving any out of their old groups; resolves to it. */
    group(cardKeys: string[], label: string): Promise<BoardGroup>
    /** Adds a session card to a group, moving it out of its old one. */
    join(cardKey: string, groupId: string): Promise<void>
    /** Takes a session card out of its group; a group left with fewer than two members dissolves. */
    leave(cardKey: string): Promise<void>
    rename(groupId: string, label: string): Promise<void>
    /** Dissolves the group: its members are back on their own cards. */
    ungroup(groupId: string): Promise<void>
    /** Pins or unpins a card: a session (its cardKey) or a group (`group:<id>`). A new pin goes last. */
    pin(cardKey: string, pinned: boolean): Promise<void>
    /** Moves a pinned card's tab to just before another pinned card's tab, or to the end of the pinned tabs (null). */
    movePin(cardKey: string, beforeKey: string | null): Promise<void>
    /**
     * Removes the git worktree a session card ran in, with its branch (and its remote branch once merged). Without
     * force it touches nothing when that would lose work and reports why ('kept'); with force it removes regardless.
     */
    cleanUpWorktree(row: RowRef, force: boolean): Promise<WorktreeCleanup>
    /**
     * The git worktree a session card works in, read now with Chad's access (for a row whose worktreeUnchecked says the
     * lists could not tell), its path relative to home like a row's; null when in none.
     */
    worktreeOf(row: RowRef): Promise<Worktree | null>
  }
  attachments: {
    /** Where the renderer loads a saved attached image from (an orbit-attachment: URL); main serves only its own folder. */
    url(path: string): string
  }
  sessions: {
    /** All runs, or just the requested ids, as board rows (kind 'run'), newest activity first. */
    list(runIds?: string[]): Promise<OutsideRow[]>
    /** Starts a run in the given folder; rejects when the folder does not exist. */
    start(input: NewSession): Promise<Run>
    /**
     * What the thread view shows for one session; rejects when the session is unknown. `opened` when Chad opened the view
     * himself just now (a click, a link): only that load may check a guarded folder Orbit holds no grant for, a check
     * that can show a macOS privacy prompt. The view restored at launch and every reload leave it out.
     */
    thread(ref: SessionRef, opts?: { opened?: boolean }): Promise<SessionThread>
    /** A live view can ask for only the rows changed since its last read. Null starts with a full snapshot. */
    threadUpdate?(ref: SessionRef, base: number | null, opts?: { opened?: boolean }): Promise<ThreadUpdate>
    /** Subagents, newest started first. Null on a read failure so the view can keep its last list. */
    subagents(ref: SessionRef): Promise<Subagent[] | null>
    /** A read-only transcript page, oldest first within the page. Null cursor requests the newest page. */
    subagentPage(ref: SessionRef, id: string, cursor: string | null): Promise<SubagentPage | null>
    /** An explicit visit clears this session's existing bell entries, including ones already marked read. */
    clearNotices(ref: SessionRef): Promise<void>
    /** What a new session under this card's top session starts with (provider, model, folder, Fork); rejects when unknown. */
    childDefaults(ref: SessionRef): Promise<ChildDefaults>
    /**
     * Replaces a run's extra folders (absolute paths) and tells its session; resolves to the list saved, cleaned
     * (validateExtraFolders). Rejects with the refusal's reason, for an unknown session, and for one that is not a run.
     */
    setExtraFolders(ref: SessionRef, folders: string[]): Promise<string[]>
    /** Broadcasts { kind: 'thread', key } while the session's record is written, until unwatch. */
    watch(ref: SessionRef): Promise<void>
    unwatch(ref: SessionRef): Promise<void>
    /**
     * Sends from the thread view: continues the session in place, or into the live process that holds it. Resolves to the
     * ref the view shows next (a run ref once Orbit drives it); rejects with the reason when it may not reply now.
     */
    reply(ref: SessionRef, text: string, images?: Attachment[], command?: string, liveCodex?: boolean): Promise<SessionRef>
    /**
     * Runs a shell command (`!cmd`) in the session's folder through Chad's login shell; starts no turn. It shows in the
     * thread as it runs, and his next reply carries it and its output to the agent. Rejects when the folder is unknown.
     */
    shell(ref: SessionRef, command: string, watched?: boolean): Promise<void>
    dismissCheck(ref: SessionRef, id: string): Promise<void>
    activity(): Promise<Activities>
    previews(ref: SessionRef): Promise<Preview[]>
    openPreview(ref: SessionRef, preview: Preview, https: boolean): Promise<void>
    /** Stops the shell commands running in the session, or only the one `runId` names. */
    stopShell(ref: SessionRef, runId?: string): Promise<void>
    /** Starts reading the terminal environment shell commands run with (a `!` was typed), so the first one does not wait. */
    warmShell(): Promise<void>
    /** Send again on the session's failed held reply: it goes once the session may be replied to, then those behind it. */
    retryHeld(ref: SessionRef): Promise<void>
    dismissHeld(ref: SessionRef, row: number): Promise<void>
    /**
     * Renames the session (trimmed, 1 to 200 characters) and sends the name on to its provider app. `orbitOnly`: the
     * name stays in Orbit, `why` says why (the app takes no renames, or has no copy of it). Rejects an unknown session,
     * one not started yet, or an invalid title.
     */
    rename(ref: SessionRef, title: string): Promise<RenameReach>
    /** Marks a run done (to Previous work), or not done. */
    setDone(runId: string, done: boolean): Promise<void>
    /** Recent working folders (absolute), newest first, at most 12. */
    folders(): Promise<string[]>
    /**
     * The recent folder a new session's first message confidently belongs in, when it is not `folder` (an absolute
     * folder or SCRATCH); null otherwise, and always for a folder just chosen in the dialog.
     */
    checkFolder(folder: string, text: string): Promise<string | null>
    /** The native folder dialog; null when cancelled. */
    chooseFolder(): Promise<string | null>
    /** Which of these extra folders (absolute) are gone: nothing there, or no longer a folder. */
    goneFolders(folders: string[]): Promise<string[]>
  }
  todos: {
    /** Open follow-ups, those closed in the last 7 days, and the suggestions still waiting on Chad. */
    list(): Promise<{ todos: Todo[]; suggestions: TodoSuggestion[] }>
    create(input: NewTodo): Promise<Todo>
    update(id: string, patch: TodoPatch): Promise<void>
    /** Closes it as done (the default) or dismisses it. */
    close(id: string, kind?: 'closed' | 'dismissed'): Promise<void>
    reopen(id: string): Promise<void>
    /** Reverses one change by restoring what it replaced; the reversal is itself recorded. */
    undo(eventId: string): Promise<void>
    /** Removes it from the list (soft delete); resolves to the id of the event that records it, which undo reverses. */
    remove(id: string): Promise<string>
    /** Opens the session it came from in its app; rejects when it has none. Marks nothing seen. */
    openSource(id: string): Promise<void>
    /** Applies a pending suggestion as Tasks' change, or marks it stale when its target is no longer open. */
    acceptSuggestion(id: string): Promise<void>
    /** Drops a pending suggestion; no todo changes. */
    dismissSuggestion(id: string): Promise<void>
  }
  /** Task groups: gathering tasks, Group similar, and Screen and send. Every change tells the windows `todos`. */
  tasks: {
    /** The live task groups, oldest first, and this week's screen pass rate. */
    groups(): Promise<{ groups: TaskGroup[]; passRate: TaskPassRate }>
    /**
     * A new group of Chad's; its name is trimmed and 1 to 60 characters. `todoIds` move into it in the same change
     * (each a live todo, or nothing is made).
     */
    createGroup(name: string, todoIds?: string[]): Promise<TaskGroup>
    /** Renames the group, and its live Home group with it. */
    renameGroup(id: string, name: string): Promise<void>
    /** Where its tasks with no usable source folder run (an absolute path), or null to clear it. */
    setGroupFolder(id: string, folder: string | null): Promise<void>
    /** Replaces the group's extra folders (absolute paths); resolves to the list saved, cleaned. */
    setGroupExtraFolders(id: string, folders: string[]): Promise<string[]>
    /** Dissolves the group, moving its tasks to no group; resolves to the batch id undoBatch reverses. */
    dissolveGroup(id: string): Promise<string>
    /** Moves a task into a live group, or out of any with null. */
    move(todoId: string, groupId: string | null): Promise<void>
    /** One housekeeping call groups the open tasks of one kind in no group; rejects with why when housekeeping is off. */
    groupSimilar(kind: TodoKind): Promise<GroupSimilarResult>
    /** Reverses a Group similar or a dissolve. */
    undoBatch(batchId: string): Promise<void>
    /**
     * Screens the group's open unsent Auto tasks; resolves per task id to its screen or why it has none. Each call's
     * verdicts are stored, and the windows told `todos`, as that call lands.
     */
    screen(groupId: string): Promise<Record<string, TaskScreenResult>>
    /** Where each open unsent task of the group would run now, and whether the group's saved folder is gone. */
    sendPreview(groupId: string): Promise<SendPreview>
    /** Starts one session per ticked task and gathers them on Home; a refused task is named in `failed`, the rest still go. */
    send(req: SendRequest): Promise<SendResult>
  }
  /** The Agents tab: standing agents (scheduled tasks, routines, automations) and cloud runs across providers. */
  standing: {
    /** Every standing agent the local sources know now, with the last cloud fetch's; never fetches. */
    list(): Promise<StandingList>
    /**
     * What main holds from its reads so far, reading no store: what a window that just opened shows (the Agents tab's
     * count) without making a source read its store before the session scan it reuses has run.
     */
    held(): Promise<StandingList>
    /**
     * Fetches the cloud sources again (Codex Cloud): always when `force` (the Refresh button), else only when the last
     * fetch is older than STANDING_REFRESH_AFTER_MS (arriving on the tab). A 'standing' change follows when what is
     * listed changed; list() then reads it.
     */
    refresh(force?: boolean): Promise<void>
    /**
     * Opens a standing agent in its provider's app or on the web: `runId` names one of its runs, else its own page or
     * latest run. Main builds the link from what it read; rejects when there is none.
     */
    open(key: string, runId?: string): Promise<void>
  }
  /** The Sites tab: the pages Chad's agents published, Claude artifacts and ChatGPT Sites, in one list. */
  sites: {
    /** Every site the sources know now, with the last ChatGPT Sites fetch's; never fetches. */
    list(): Promise<SiteList>
    /**
     * Fetches the network sources again (ChatGPT Sites): always when `force` (the Refresh button), else only when the
     * last fetch is older than SITES_REFRESH_AFTER_MS (arriving on the tab). A 'sites' change follows when what is
     * listed changed; list() then reads it.
     */
    refresh(force?: boolean): Promise<void>
    /** Opens a site's address in the browser; main takes it from what it read, never from the renderer. */
    open(key: string): Promise<void>
    /**
     * Changes a collection site's title through its collection's MCP server (site MCPs), on the CLI's own sign-in.
     * Rejects with the server's sentence when it refuses. A 'sites' change follows.
     */
    changeTitle(collectionKey: string, id: string, title: string): Promise<CollectionSite>
    /**
     * Changes a collection site's address. `confirmed` is the user's explicit confirm when the change breaks the old
     * link; without it such a change is refused before it reaches the server. A 'sites' change follows.
     */
    changeAddress(collectionKey: string, id: string, name: string, confirmed: boolean): Promise<CollectionSite>
    /** Chad's groups of sites (siteGroups.ts): live groups in the order made, and which group each grouped key is in. */
    layout(): Promise<SiteLayout>
    /**
     * Makes a group of these sites (at least two distinct keys) under label, each leaving any group it was in (one left
     * with fewer than two sites dissolves); resolves to it. A 'siteGroups' change follows, as after each change below.
     */
    group(siteKeys: string[], label: string): Promise<SiteGroup>
    /** Puts a site in a live group, out of any group it was in (one left with fewer than two sites dissolves). */
    join(siteKey: string, groupId: string): Promise<void>
    /** Takes a site out of its group; the group dissolves when fewer than two sites remain. A site in none is left as is. */
    leave(siteKey: string): Promise<void>
    renameGroup(groupId: string, label: string): Promise<void>
    /** Dissolves the group: its sites are back in their own sections. */
    ungroup(groupId: string): Promise<void>
  }
  foryou: {
    /**
     * Sends Chad's words and the open list to the Tasks session at once; every op in its reply counts as his
     * request. Resolves to its one-line reply; rejects when Tasks is off or the exchange fails.
     */
    tell(text: string, images: Attachment[]): Promise<{ reply: string | null }>
    /** The extra folders every Tasks send starts with (the `tasks.extraFolders` setting). */
    extraFolders(): Promise<string[]>
    /** Replaces them (absolute paths); resolves to the list saved, cleaned. */
    setExtraFolders(folders: string[]): Promise<string[]>
    /** Why batching is paused (three failures in a row), or null while it runs. */
    status(): Promise<{ paused: string | null }>
    /** Clears the pause and checks the queue now. */
    resume(): Promise<void>
  }
  /** Talking to a session: live voice on Codex, turn by turn on the Mac's speech everywhere else. */
  voice: VoiceBridge
  /**
   * The tracked sessions matching every word of the query, by title, first message, folder or a recorded prompt or reply, best first.
   * With a folder scope (absolute or home-relative), only sessions whose primary folder matches are searched.
   * An empty scoped query returns the most recently active sessions in that folder.
   */
  search(query: string, folder?: string): Promise<SearchResults>
  cancelSearch?(): Promise<boolean>
  /** Opens an http(s) URL in the default browser; any other URL is rejected. */
  openExternal(url: string): Promise<void>
  /** Whether a link names a dismissed outside session that still opens without a board row. */
  isDismissedSessionLink(href: string): Promise<boolean>
  /**
   * Opens a link in an agent's message: a web link in the browser; a local file (absolute, `~/`, `file:`, or relative
   * to `folder`) as a document or source file in its default app, anything that could run on opening revealed in Finder.
   */
  openLink(href: string, folder: string | null): Promise<void>
  /**
   * Shows the local file a link in an agent's message names (as openLink resolves it) selected in Finder, whatever its
   * type. Rejects with why when the link names no file or nothing is there.
   */
  revealLink(href: string, folder: string | null): Promise<void>
  /** Opens System Settings at Privacy & Security > Files and Folders; main opens that page and no other. */
  openPrivacySettings(): Promise<void>
  updates: {
    /** The running Orbit's version ("0.1.18"). */
    version(): Promise<string>
    /** The update's state; nothing downloaded or downloading in a launch that is not the packaged app. */
    state(): Promise<UpdateState>
    /**
     * Looks for the newest release now and starts downloading it when it is newer than both the running Orbit and any
     * update already downloaded. Resolves with the state after the check; rejects with why it failed (always, outside the
     * packaged app).
     */
    check(): Promise<UpdateState>
    /** Quits Orbit and installs the downloaded update; rejects until one is downloaded. */
    install(): Promise<void>
  }
  /** Orbit's own notifications (the bell): what a newly installed version brought, and what sessions sent. */
  notifications: {
    /** Every notification, newest first. */
    list(): Promise<OrbitNotification[]>
    /**
     * Marks what the bell showed read (`shown`, shownThrough): every release, the update it listed, and the sessions'
     * notifications up to the newest it listed, so one that arrived since stays unread. A `notifications` change follows
     * when any was unread.
     */
    markAllRead(shown: ShownThrough): Promise<void>
  }
  releaseNotes: {
    /** The release history this copy carries, newest first, with whether it carries one and why it did not read. */
    list(): Promise<ReleaseNotes>
  }
  /** The installed Claude Code version ("2.1.319"); null when claude is not found or its version does not read. */
  claudeVersion(): Promise<string | null>
  /**
   * Resolves once main's launch has finished: the terminal's environment is in and the runs open at the last quit are
   * checked. Until then most calls wait; the few that answer hold what that quit left, and main's change events at the
   * end of the launch have a page read them again. Rejects with why when the launch failed.
   */
  launched(): Promise<void>
  usage: {
    /**
     * The last usage read of every visible, installed provider; a provider not read yet is absent. Main reads usage
     * again itself (on a timer, after turns, on Check again and on hiding or showing a provider) and says so with a
     * `usage` change.
     */
    get(): Promise<UsageSnapshot>
  }
  models: {
    /**
     * The models each visible, installed provider's CLI last listed for the account, saved across launches; a provider
     * not read yet is absent. Main reads them again itself (at launch, daily, on Check again and on showing a provider)
     * and says so with a `models` change.
     */
    get(): Promise<DiscoveredModels>
  }
  hours: {
    /** Active agent time this week so far and last week in the work time zone. */
    get(): Promise<WeekHours>
  }
  /** A session's terminal panel (shared/terminal.ts). */
  terminals: {
    /** The session's terminals. */
    list(ref: SessionRef): Promise<TerminalInfo[]>
    /** Opens the session's terminal of `kind` at this size, or returns the one that runs; rejects with why it cannot. */
    open(ref: SessionRef, kind: TerminalKind, cols: number, rows: number): Promise<TerminalInfo>
    /** Cancels the session's agent terminal while it is starting: its open rejects (TERMINAL_CANCELLED). */
    cancel(ref: SessionRef): Promise<void>
    /** What the terminal wrote that is still kept, to show again in a new view. */
    replay(id: string): Promise<string>
    close(id: string): Promise<void>
    input(id: string, data: string): void
    resize(id: string, cols: number, rows: number): void
    visible(id: string, visible: boolean): void
    /** This window fell behind drawing the terminal's output (`paused`), or caught up: main stops or resumes reading it. */
    flow(id: string, paused: boolean): void
    /** Opens the terminal's native context menu (at `anchor` when opened from the keyboard, else at the pointer). */
    menu(id: string, hasSelection: boolean, anchor?: { x: number; y: number }): void
    /** Writes text copied from a terminal's selection to the system clipboard using main's one-time Copy token. */
    copyText(token: string, text: string): void
    /** A terminal's output as it comes, for every terminal. Returns an unsubscribe function. */
    onData(cb: (id: string, data: string) => void): () => void
    /** Actions chosen in a terminal's native context menu (`copy`, `paste`, `selectAll`). Returns an unsubscribe function. */
    onAction(cb: (id: string, action: TerminalMenuAction) => void): () => void
  }
  /** Subscribe to main-process change broadcasts. Returns an unsubscribe function. */
  onChange(cb: (event: ChangeEvent) => void): () => void
  /**
   * What waits to be shown, cleared as it is taken: the session key (`outside:<id>` or `run:<id>`) of an orbit:// link, or
   * a Settings page's place (settingsPlace: Release notes from the menu bar, or the page a sending notice names); null when nothing waits. Main holds the newest link until the page takes it, so one that arrives before the page is ready waits.
   */
  pendingNavigate(): Promise<string | null>
  /** Subscribe to orbit:// link arrivals; cb then takes the link with pendingNavigate(). Returns an unsubscribe function. */
  onNavigate(cb: () => void): () => void
}

export const PERMISSION_PROFILES = ['auto', 'full'] as const
export type PermissionProfile = (typeof PERMISSION_PROFILES)[number]
export const isPermissionProfile = (v: unknown): v is PermissionProfile => PERMISSION_PROFILES.includes(v as PermissionProfile)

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
 * A side session an agent asked to start outside its session's folder, in a project the user did not name: it starts
 * once the user approves it in the composer (a click, or a typed "yes"). Shown as Orbit will start it.
 */
export interface StartProposal {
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
   */
  | { type: 'delivery.uncertain'; text: string; resend?: 'fresh' | 'none'; messageSeq?: number }
  /**
   * After a restart: the provider's record of the session as Orbit found it, stored when it is missing or
   * unreadable, and when it is found again after either.
   */
  | { type: 'recovery.record'; record: RecoveryRecord }
  /** Chad resolved an uncertain delivery (sent it again or dismissed it). */
  | { type: 'delivery.resolved' }
  /**
   * Chad continued a filed outside session in Orbit: from here Orbit drives it. model is the one it continues on;
   * defaultModel when the outside session's model was unknown and the provider's default was used.
   */
  | { type: 'external.driven'; model: string; defaultModel: boolean }
) & { replayed?: true }



