import type { ShellRun } from './shell'
import type { TerminalInfo, TerminalKind } from './terminal'
import type { FileListing } from './files'
import type { GitProgress } from './git'
import type { LinearTicket } from './tickets'
import type { Attachment, StoredAttachment } from './attachments'
import type { ApprovalHookInfo, HookProvider } from './approvalHook'
import type { StorageKind, StorageLocation } from './storage'
import type { DotStatus } from './dot'
import type { RemoteControlDevices, RemoteControlPairing, RemoteControlProvider, RemoteControlStatus } from './remoteControl'
import type { OutsideApprovalAnswer, OutsideApprovalResult } from './outsideApproval'
import type { ChildDefaults, NewSession, SessionRef, SessionThread, ThreadToolCall } from './thread'
import type { VoiceBridge } from './voice'
import type { ThemeFiles, WindowGround } from './themes'
import type { CollectionSite } from './siteCollections'
import type { SiteList } from './sites'
import type { GoalRunJobs, StandingList } from './standing'
import type { AgentDetection } from './agents'
import type { CommandListing, CommandTarget, SlashCall } from './commands'
import type { UsageSnapshot } from './usage'
import type { DiscoveredModels } from './models'
import type { WeekHours } from './schedule'
import type { SessionCost } from './cost'

export type GoalStatus = 'ready' | 'working' | 'needs_you' | 'ready_to_review' | 'done'

/**
 * Why a card in Needs you waits on Chad: a tool approval, a question card, or a question housekeeping judged its last
 * message to ask in text. When several apply the most explicit wins (needsYouReason).
 */
export type NeedsYouReason = 'approval' | 'question' | 'text'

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

export type RunStatus = 'starting' | 'running' | 'idle' | 'completed' | 'failed' | 'interrupted'

export interface Goal {
  id: string
  title: string
  slug: string
  icon: string
  color: string
  tabPosition: number
  tabOpen: boolean
  homeFolder: string
  doneAt: string | null
  status: GoalStatus
  summary: string
  /** The latest generated update line of the goal's runs; generated text, shown with its Generated label. */
  updateLine: string | null
  /** ISO time of the goal's latest activity: its newest run event or start, else its creation. */
  lastActivityAt: string
  /** The providers the goal's runs used, in no order; empty for a goal with no runs. */
  providers: Provider[]
  /** While it is working only because its sessions work in background: their jobs together; 0 otherwise. */
  background: number
  /** The names of those jobs that have one, in run order; absent when none does, or it is not in background. */
  jobs?: string[]
  /** While it needs Chad: why, the most explicit of its waiting runs' reasons; absent otherwise. */
  waitingReason?: NeedsYouReason
}

export interface NewGoal {
  title: string
  icon: string
  color: string
}

export type GoalPatch = Partial<Pick<Goal, 'title' | 'icon' | 'color'>>

/** goalId names the goal a run change belongs to; without it, anything may have changed. */
/**
 * 'outside': sessions started outside Orbit were listed or got a goal suggestion. 'todos': a follow-up or suggestion
 * changed. 'foryou': the Tasks session paused or resumed (foryou.status changed).
 */
export type ChangeEvent =
  | { kind: 'goals'; goalId?: string }
  | { kind: 'settings'; key: string }
  | { kind: 'outside' }
  | { kind: 'todos' }
  | { kind: 'foryou' }
  /** A goal-less run changed (started, status, pending, done, filed). */
  | { kind: 'sessions' }
  /** The watched record of one session (`sessionKey`) was written. */
  /**
   * A session's record changed. When a reply Orbit held for it went out: `movedTo` is the session it continues in, and
   * `sent` the text delivered (every held message, joined as one reply).
   */
  | { kind: 'thread'; key: string; movedTo?: SessionRef; sent?: string }
  /** The shell commands Chad ran in a session's thread view (`!cmd`) changed: `shells` is them all now, by session key. */
  | { kind: 'shells'; key: string; shells: ShellRun[] }
  /** A session's terminals changed (one opened or ended, or became busy or idle): `terminals` is them all now, by session key. */
  | { kind: 'terminals'; key: string; terminals: TerminalInfo[] }
  /** A theme file was added, edited or removed. */
  | { kind: 'themes' }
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
  /** A published site changed (a session published or updated one, a ChatGPT Sites fetch); sites.list() reads them. */
  | { kind: 'sites' }
  /** A provider's phone connection changed (remote control turned on or off, connected, lost); remoteControl.status() reads it. */
  | { kind: 'remoteControl'; provider: RemoteControlProvider }
  /** The ChatGPT dot's state changed (found, lost, live or polling, failed); dot.status() reads it. */
  | { kind: 'dot' }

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

/** A follow-up Chad will come back to: his own, or one Tasks took from a session's finished turn. */
export interface Todo {
  id: string
  text: string
  /** The day it is due, YYYY-MM-DD; null when it has none. */
  dueOn: string | null
  goalId: string | null
  origin: 'manual' | 'session'
  /** The session it came from, with its title and whether it opens in its app; null for a manual todo. */
  source: { provider: Provider; nativeRef: string; title: string | null; opens: boolean } | null
  state: 'open' | 'done' | 'dismissed'
  createdBy: TodoActor
  createdAt: string
  closedAt: string | null
  closedBy: TodoActor | null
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
  goalId?: string | null
}

export type TodoPatch = Partial<Pick<NewTodo, 'text' | 'dueOn' | 'goalId'>>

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
  createdBy: 'chad' | 'housekeeping'
  createdAt: string
  /** The Home group its latest send made or joined; null when none, or when that group has dissolved. */
  boardGroupId: string | null
  /** Its open tasks (sent or not): a group with none is done, and Group similar adds nothing to it. */
  openCount: number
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
  | { op: 'add'; text: string; due: string | null; from: string | null; goal: string | null }
  | { op: 'close'; id: string; why: string }
  | { op: 'merge'; keep: string; drop: string[] }
  | { op: 'edit'; id: string; text?: string; due?: string | null }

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
  | { status: 'removed'; name: string; branch: string | null }
  | { status: 'kept'; name: string; branch: string | null; uncommitted: number; unsaved: number; running: number }

/** A cleanup that kept the worktree because removing it would lose work. */
export type KeptWorktree = Extract<WorktreeCleanup, { status: 'kept' }>

/** A session started outside Orbit (terminal, Claude desktop, the Codex app), as the filing list shows it. */
export interface OutsideRow {
  /** An outside session's id, or a goal-less run's id (`kind: 'run'`). */
  id: string
  /** 'outside': started outside Orbit and only observed; 'run': a goal-less run Orbit drives. */
  kind: 'outside' | 'run'
  provider: Provider
  /** The session's name: Chad's rename or the app's title (session_titles) first, else its own title, when it has one. */
  title: string | null
  /**
   * `title` is only its instruction's first line: a goal-less run with neither a session nor a generated title. Absent
   * when the title is a real one (the app's, a generated one, Chad's rename).
   */
  instructionTitle?: true
  /** Where Chad's rename stands with the session's app; null when there is nothing to show. */
  sync: SessionSync
  /** The first user message as one plain line, capped for showing. */
  firstMessage: string
  /** The working folder, relative to home (~) when under it; null when the record names none. */
  folder: string | null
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
  /** The goal suggested for it: 'folder' for a folder match, 'generated' when housekeeping suggested it. */
  suggestion: { goalId: string; source: 'folder' | 'generated' } | null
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
   * It waits on Chad: a tool approval open in Orbit, a question card or open request, a last turn judged to ask in
   * text, or Claude desktop saying it waits.
   */
  needsYou: boolean
  /** Why it waits, while needsYou and the reason is known; absent otherwise (Claude desktop's own flag names none). */
  waitingReason?: NeedsYouReason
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
   * pin as a goal-less run; `run:<id>` for a run with no native ref yet.
   */
  cardKey: string
  /**
   * Background jobs (shells, subagents) its record shows started and not yet ended, as last read; absent or empty when
   * none. Whether they still count is liveBackgroundJobs'.
   */
  jobs?: BackgroundJob[]
  /** Linear tickets the session created, in creation order; absent when none. */
  tickets?: LinearTicket[]
  /**
   * While its last turn runs: that turn's latest step (its newest tool call, else its newest line of text), as last
   * read from its record or, for a run Orbit drives, its events. Absent when the turn has ended or shows no step yet.
   */
  step?: SessionStep
  /** What its work would cost at API list prices, from its record's token usage; absent until read or when none. */
  cost?: SessionCost
}

/** Which board row: an outside session or a goal-less run, by id. */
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
   * Keys of pinned cards in their tab order (pin order: a new pin goes last, until Chad reorders): `goal:<id>`, a
   * session's cardKey, or `group:<id>`. Each pinned card is also a tab, left of every other tab.
   */
  pinned: string[]
}

/** One indexed row matching a search; the goal's title and done state come from the goals list. */
export interface SearchHit {
  goalId: string
  kind: 'goal' | 'decision' | 'file' | 'run'
  refId: string
  text: string
}

/** A tracked session matching a search (on the board or gone quiet off it): what its result line shows and opens. */
export interface SessionHit {
  /** As its board row: an outside session's id, or a goal-less run's id (`kind: 'run'`). */
  id: string
  kind: OutsideRow['kind']
  provider: Provider
  /** As its card names it: its title, else its first message. */
  title: string
  /** Its working folder, relative to home (~) when under it; null when its record names none. */
  folder: string | null
  /** ISO time of its latest activity, recorded or listed. */
  activityAt: string
}

/** A search's answer: the sessions matching, best first and at most 20, and the goal index's hits. */
export interface SearchResults {
  sessions: SessionHit[]
  hits: SearchHit[]
  /** When one of the two could not be searched: which, and why. The other's results are still here. */
  error?: string
}

/** The typed surface preload exposes as window.orbit. */
export interface OrbitBridge {
  commands: {
    list(target: CommandTarget): Promise<CommandListing>
  }
  /** The `@` menu's files: the target's working folder, relative paths (none when its folder is not known). */
  files: {
    list(target: CommandTarget): Promise<FileListing>
  }
  goals: {
    list(): Promise<Goal[]>
    create(input: NewGoal): Promise<Goal>
    update(id: string, patch: GoalPatch): Promise<void>
    reorder(orderedIds: string[]): Promise<void>
    setTabOpen(id: string, open: boolean): Promise<void>
    markDone(id: string): Promise<void>
    reopen(id: string): Promise<void>
  }
  pending: {
    list(goalId: string): Promise<PendingRequest[]>
    /** Delivers the answer once; a second answer to the same request resolves {ok:false, reason:'already_answered'}. */
    answer(pendingId: string, answer: RequestAnswer): Promise<AnswerResult>
  }
  runs: {
    /** Starts a new step and run. Main picks the folder: the goal's most recent run folder, else its home. */
    start(goalId: string, provider: Provider, instruction: string, opts: StartRunOptions): Promise<Run>
    /** Sends to an existing run, with any attached images; mid-turn messages steer or queue on the same process. */
    /** `command`: the `/` menu command the text calls, when a row completed it; main refuses it if it has gone since. */
    continue(runId: string, text: string, images?: Attachment[], command?: string): Promise<void>
    interrupt(runId: string): Promise<void>
    /** Turns fast mode on or off for the run's next messages (an Orbit run on a model that offers it). */
    setFast(runId: string, fast: boolean): Promise<void>
    /** Sets the effort of the run's next messages (an Orbit run on a catalog model; one of effortsFor(model)). */
    setEffort(runId: string, effort: string): Promise<void>
    /**
     * Switches the run's next messages to another model of its provider (an Orbit run on a catalog model; one of
     * switchableModels(run)). Its effort and speed follow (choiceForModel): a level or Fast the new model lacks resets.
     */
    setModel(runId: string, model: string): Promise<void>
    /**
     * Chad's choice on the run's open uncertain delivery: 'resend' sends it again once, 'dismiss' only records it.
     * `deliverySeq`, the delivery event's sequence number the choice was made on: another open now is left alone.
     * { ok: false } when nothing is open (already resolved), or another is.
     */
    resolveDelivery(runId: string, action: DeliveryAction, deliverySeq?: number): Promise<{ ok: boolean }>
    listForGoal(goalId: string): Promise<Run[]>
    /** Stored events of the goal's runs with cursor > afterCursor (all when omitted), in run order then sequence. */
    events(goalId: string, afterCursor?: number): Promise<RunEvent[]>
    /** Records that the run's final output was seen. No-op without unseen output. */
    markSeen(runId: string): Promise<void>
    /**
     * What a handoff from fromRunId would carry, for the preview. The instruction is empty: it is the composer's
     * text, and main puts it first when the run starts.
     */
    previewHandoff(goalId: string, fromRunId: string): Promise<HandoffPacket>
  }
  settings: {
    get(key: string): Promise<string | null>
    set(key: string, value: string): Promise<void>
  }
  agents: {
    /**
     * Which agent CLIs are installed (the launch detection, cached; `fresh` runs it again, for setup's Check again),
     * and the preferred agent as stored after it.
     */
    detect(fresh?: boolean): Promise<AgentDetection>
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
  decisions: {
    /** The goal's confirmed decisions, then its open candidates; dismissed ones are left out. */
    list(goalId: string): Promise<Decision[]>
    /** A decision Chad recorded himself: confirmed and his. */
    addOwn(goalId: string, text: string): Promise<Decision>
    /** Confirms a decision, with edited text when given. A confirmed decision is Chad's, edited or not. */
    confirm(id: string, text?: string): Promise<Decision>
    dismiss(id: string): Promise<void>
  }
  comparisons: {
    /** What a second opinion on runId's answer would carry, for the preview; never the answer itself. */
    previewOpinion(goalId: string, runId: string): Promise<OpinionPacket>
    /** What a review of the target would carry: the exact answer text or file version. */
    previewReview(goalId: string, target: CompareTarget): Promise<ReviewPacket>
    /** Starts the comparison run; a repeated requestId returns the run it started and starts nothing. */
    start(goalId: string, req: CompareRequest): Promise<Run>
    /** The goal's comparisons, oldest first. */
    list(goalId: string): Promise<Comparison[]>
    /** Starts one step on the reviewed run's provider, model and folder with the selected findings. Same requestId rule. */
    adopt(reviewRunId: string, findingIds: string[], requestId: string): Promise<Run>
    /** A file review's snapshot as text: its first 200 KB, or null text for a binary file. Reads only the stored snapshot. */
    snapshotText(comparisonId: string): Promise<{ text: string | null; truncated: boolean }>
    /** Shows a file review's stored snapshot in Finder. */
    revealSnapshot(comparisonId: string): Promise<void>
  }
  artifacts: {
    /** The latest version of each of the goal's files still on disk, flagged when the file changed since. */
    current(goalId: string): Promise<ArtifactVersion[]>
  }
  outside: {
    /** Sessions started outside Orbit awaiting Chad (not filed, not dismissed), newest activity first. */
    list(): Promise<OutsideRow[]>
    /**
     * Files the session under goalId: one step and one run (origin 'external') showing its last completed turn.
     * Only this call files; filing again returns the same run. Starts and drives no CLI.
     */
    file(id: string, goalId: string): Promise<Run>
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
    /** Pins or unpins a card: a goal (`goal:<id>`), a session (its cardKey) or a group (`group:<id>`). A new pin goes last. */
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
    /** Goal-less runs as board rows (kind 'run'), newest activity first. */
    list(): Promise<OutsideRow[]>
    /** Starts a goal-less run in the given folder; rejects when the folder does not exist. */
    start(input: NewSession): Promise<Run>
    /**
     * What the thread view shows for one session; rejects when the session is unknown. `opened` when Chad opened the view
     * himself just now (a click, a link): only that load may check a guarded folder Orbit holds no grant for, a check
     * that can show a macOS privacy prompt. The view restored at launch and every reload leave it out.
     */
    thread(ref: SessionRef, opts?: { opened?: boolean }): Promise<SessionThread>
    /** What a new session under this card's top session starts with (provider, model, folder, Fork); rejects when unknown. */
    childDefaults(ref: SessionRef): Promise<ChildDefaults>
    /** Broadcasts { kind: 'thread', key } while the session's record is written, until unwatch. */
    watch(ref: SessionRef): Promise<void>
    unwatch(ref: SessionRef): Promise<void>
    /**
     * Sends from the thread view: continues the session in place, or into the live process that holds it. Resolves to the
     * ref the view shows next (a run ref once Orbit drives it); rejects with the reason when it may not reply now.
     */
    reply(ref: SessionRef, text: string, images?: Attachment[], command?: string): Promise<SessionRef>
    /**
     * Runs a shell command (`!cmd`) in the session's folder through Chad's login shell; starts no turn. It shows in the
     * thread as it runs, and his next reply carries it and its output to the agent. Rejects when the folder is unknown.
     */
    shell(ref: SessionRef, command: string): Promise<void>
    /** Stops the shell commands running in the session, or only the one `runId` names. */
    stopShell(ref: SessionRef, runId?: string): Promise<void>
    /** Starts reading the terminal environment shell commands run with (a `!` was typed), so the first one does not wait. */
    warmShell(): Promise<void>
    /** Send again on the session's failed held reply: it goes once the session may be replied to, then those behind it. */
    retryHeld(ref: SessionRef): Promise<void>
    /**
     * Renames the session (trimmed, 1 to 200 characters) and sends the name on to its provider app. `orbitOnly`: the
     * name stays in Orbit, `why` says why (the app takes no renames, or has no copy of it). Rejects an unknown session,
     * one not started yet, or an invalid title.
     */
    rename(ref: SessionRef, title: string): Promise<RenameReach>
    /** Marks a goal-less run done (to Previous work), or not done. */
    setDone(runId: string, done: boolean): Promise<void>
    /** Moves a goal-less run (and its step) into a goal. */
    file(runId: string, goalId: string): Promise<void>
    /** Recent working folders (absolute), newest first, at most 12. */
    folders(): Promise<string[]>
    /**
     * The recent folder a new session's first message confidently belongs in, when it is not `folder` (an absolute
     * folder or SCRATCH); null otherwise, and always for a folder just chosen in the dialog.
     */
    checkFolder(folder: string, text: string): Promise<string | null>
    /** The native folder dialog; null when cancelled. */
    chooseFolder(): Promise<string | null>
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
    /** Dissolves the group, moving its tasks to no group; resolves to the batch id undoBatch reverses. */
    dissolveGroup(id: string): Promise<string>
    /** Moves a task into a live group, or out of any with null. */
    move(todoId: string, groupId: string | null): Promise<void>
    /** One housekeeping call groups the open tasks in no group; rejects with why when housekeeping is off. */
    groupSimilar(): Promise<GroupSimilarResult>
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
    /**
     * The sessions filed under goals whose background jobs may still run, whatever their goal's status, for Running
     * now. Never reads a provider's record: what the watcher last stored. A 'goals' change follows when one changes.
     */
    goalJobs(): Promise<GoalRunJobs[]>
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
  }
  foryou: {
    /**
     * Sends Chad's words and the open list to the Tasks session at once; every op in its reply counts as his
     * request. Resolves to its one-line reply; rejects when Tasks is off or the exchange fails.
     */
    tell(text: string): Promise<{ reply: string | null }>
    /** Why batching is paused (three failures in a row), or null while it runs. */
    status(): Promise<{ paused: string | null }>
    /** Clears the pause and checks the queue now. */
    resume(): Promise<void>
  }
  /** Talking to a session: live voice on Codex, turn by turn on the Mac's speech everywhere else. */
  voice: VoiceBridge
  /**
   * Everything matching every word of the query: tracked sessions by title, first message and folder, and goals,
   * decisions, file names and run titles, best first. Done and closed-tab goals included.
   */
  search(query: string): Promise<SearchResults>
  /** Opens an http(s) URL in the default browser; any other URL is rejected. */
  openExternal(url: string): Promise<void>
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
    /** This week's agent hours, scheduled human hours elapsed so far and their ratio. */
    get(): Promise<WeekHours>
  }
  /** A session's terminal panel (shared/terminal.ts). */
  terminals: {
    /** The session's terminals. */
    list(ref: SessionRef): Promise<TerminalInfo[]>
    /** Opens the session's terminal of `kind` at this size, or returns the one that runs; rejects with why it cannot. */
    open(ref: SessionRef, kind: TerminalKind, cols: number, rows: number): Promise<TerminalInfo>
    /** What the terminal wrote that is still kept, to show again in a new view. */
    replay(id: string): Promise<string>
    close(id: string): Promise<void>
    input(id: string, data: string): void
    resize(id: string, cols: number, rows: number): void
    /** This window fell behind drawing the terminal's output (`paused`), or caught up: main stops or resumes reading it. */
    flow(id: string, paused: boolean): void
    /** A terminal's output as it comes, for every terminal. Returns an unsubscribe function. */
    onData(cb: (id: string, data: string) => void): () => void
  }
  /** Subscribe to main-process change broadcasts. Returns an unsubscribe function. */
  onChange(cb: (event: ChangeEvent) => void): () => void
  /**
   * The session key (`outside:<id>` or `run:<id>`) of the orbit:// link waiting to be shown, cleared as it is taken; null
   * when none waits. Main holds the newest link until the page takes it, so one that arrives before the page is ready waits.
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
  stepId: string
  /** Null for a goal-less run (started from the board's composer, or an outside session replied to in Orbit). */
  goalId: string | null
  provider: Provider
  model: string
  effort: string | null
  /** Started in fast mode (only ever true on a model that offers it). */
  fast: boolean
  permissionProfile: PermissionProfile
  folder: string
  nativeRef: string | null
  origin: 'orbit' | 'external'
  status: RunStatus
  error: string | null
  startedAt: string
  lastEventAt: string | null
  endedAt: string | null
  hasOutput: boolean
  outputSeenAt: string | null
  /** First 40 characters of the step instruction. */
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
  /** What the run's latest turn did, as one generated line; null until housekeeping wrote one. */
  updateLine: string | null
  /** Chad's Stop is under way (a Claude run waits for the turn that cancels its loops): it reads Stopping. */
  stopping?: true
  /**
   * The run's last Stop left something running it could not stop (a Codex goal whose pause was refused, so Codex may
   * start its next turn toward it): Stop stays offered, to try again, until a Stop confirms it.
   */
  stopUnfinished?: true
  /** The changed-files scan for this run hit its file cap, so its recorded artifacts may be incomplete. */
  filesTruncated: boolean
  /**
   * Housekeeping judged its latest completed turn to end on a question or choice written as text (no question card
   * records it); false once a later turn ends, and never set while housekeeping is off. For a filed session Orbit only
   * observes, only its record's judgment counts. Either stops counting once Chad starts a later step in its goal
   * (RUN_WAITS_ON_YOU_SQL). It counts only while no turn runs and the run did not fail (waitsOnYou in status.ts).
   */
  waitsOnYou: boolean
  /** The run this one was handed off from, when it started with a handoff packet. */
  handedOffFrom: string | null
  /**
   * The action of the run's step: null for a plain step, 'second_opinion' or 'review' for a comparison run (off the
   * main line), 'adopt' for adopted findings (main line).
   */
  stepAction: string | null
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

/** Every decision an approval answer can carry. */
export const APPROVAL_DECISIONS = ['accept', 'acceptForSession', 'decline'] as const
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number]

/** The user's answer to a pending request: a decision for an approval, chosen option labels for a question. */
export type RequestAnswer =
  /**
   * `version`: the version of the request its card showed (promptVersion: all a ChatGPT dot confirmation's card shows). An
   * answer to a request that has versions is delivered only while the request still holds the one it names.
   */
  | { kind: 'approval'; decision: ApprovalDecision; version?: string }
  | { kind: 'question'; answers: Record<string, string> }

/** What a pending-request answer did. Only the first answer to a request is delivered. */
export type DeliveryAction = 'resend' | 'dismiss'

/** `changed`: the request holds another version than the answer names (it changed since its card showed it); nothing was sent. */
export type AnswerResult = { ok: true } | { ok: false; reason: 'already_answered' | 'expired' | 'not_found' | 'changed' }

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

export interface StartRunOptions {
  model: string
  effort: string | null
  /** Fast mode, on a model that offers it (main refuses it on one that does not). */
  fast: boolean
  /** Start with a handoff packet: the one Chad previewed, minus what he removed. */
  handoff?: HandoffRequest
  /** Images attached to the first message. */
  images?: Attachment[]
  /** The `/` menu command the first message calls, when a row completed it; main refuses it if it has gone since. */
  command?: string
}

/**
 * What the preview sends back: everything it showed, so the packet sent is exactly the packet previewed. Main keeps
 * only these items and rejects the send when a kept decision or file no longer matches what was shown. Decisions
 * carry their text and author, since an edit or a confirmation changes what the agent would read.
 */
export interface HandoffRequest {
  fromRunId: string
  removed: { decisionIds: string[]; versionIds: string[] }
  decisions: { id: string; text: string; madeBy: 'chad' | 'generated' }[]
  questionIds: string[]
  files: { versionId: string; sha256: string; changedSince: boolean }[]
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
  /**
   * handoff: on a run's first message when it started with a handoff. text is everything the agent received;
   * instruction and context are its two parts, stored apart so the log can show them apart. items counts what was sent.
   */
  | {
      type: 'message'
      role: 'assistant' | 'user'
      text: string
      final: boolean
      /** Images sent with a user message, as main saved them under Orbit's attachments folder. */
      images?: StoredAttachment[]
      handoff?: { instruction: string; context: string; items: number }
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
   * Files a Claude subagent (an Agent call) wrote, as its Write or Edit call named them. They count among the files the
   * run changed (the artifact scan, a second opinion's check), but are never the run's own step or log line.
   */
  | { type: 'files.written'; paths: string[] }
  | { type: 'request.opened'; providerRequestId: string; kind: 'approval' | 'question'; prompt: unknown }
  | { type: 'request.closed'; providerRequestId: string }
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
  | { type: 'turn.completed'; hadFinal?: true; completedAt?: string }
  /** completedAt: as on turn.completed, for a failed turn's end. */
  | { type: 'run.failed'; message: string; completedAt?: string }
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

/** The most files one changed-files scan examines; past it the run is marked filesTruncated. */
export const MAX_SCANNED_FILES = 5000

/** One recorded content version of a file a goal's runs produced; artifacts are per goal. */
export interface ArtifactVersion {
  id: string
  artifactId: string
  goalId: string
  /** Absolute, realpath-resolved. */
  path: string
  sha256: string
  size: number
  runId: string
  recordedAt: string
  /** currentVersions only: the file on disk no longer hashes to this version. */
  changedSince: boolean
}

/** A source a decision candidate was checked against. */
export interface DecisionEvidence {
  label: string
  url: string
}

/**
 * A decision on a goal. made_by says who wrote the text: 'generated' until Chad edits it (or records his own);
 * state says whether he confirmed, dismissed, or has yet to act on it.
 */
export interface Decision {
  id: string
  goalId: string
  text: string
  state: 'candidate' | 'confirmed' | 'dismissed'
  madeBy: 'chad' | 'generated'
  sourceRunId: string | null
  evidence: DecisionEvidence[]
  /** 'lookup': the text came from a connector lookup, not from the agent's turn; left out of a handoff by default. */
  source: 'lookup' | null
  createdAt: string
  updatedAt: string
}

/** A stored event, as the run log reads it. */
export interface RunEvent {
  runId: string
  seq: number
  /** Insertion order across all runs; seq is per run, so incremental fetches page by this. */
  cursor: number
  at: string
  event: NormalizedEvent
}

/** What a handoff carries into a new run: one goal's own decisions, open questions and file versions. */
export interface HandoffPacket {
  goalId: string
  objective: string
  /** source 'lookup': found by a connector lookup; the preview starts with an unconfirmed one removed. */
  decisions: { id: string; text: string; madeBy: 'chad' | 'generated'; source: 'lookup' | null }[]
  openQuestions: { id: string; text: string }[]
  files: { versionId: string; path: string; sha256: string; changedSince: boolean }[]
  fromRunId: string
}

/** What a second opinion carries: the goal's record minus everything the answered run produced, and no answer. */
export interface OpinionPacket {
  goalId: string
  answeredRunId: string
  objective: string
  /** The question the answered run was asked. */
  question: string
  decisions: HandoffPacket['decisions']
  files: HandoffPacket['files']
  /** What was left out because the answered run produced it. */
  withheld: { answer: true; decisions: number; files: number }
  /**
   * Where the opinion runs: 'answered' (the answered run's own folder) only when nothing it wrote can be on disk: it
   * recorded no file versions, used no tool that can write, and its file walk was not truncated. Otherwise 'fresh' (a
   * new comparison folder with copies of the kept files in sources/).
   */
  folder: 'fresh' | 'answered'
}

/** What a review carries: the exact answer text or file version under review, with what it was asked to do. */
export interface ReviewPacket {
  goalId: string
  target: CompareTarget
  objective: string
  /** The question or instruction the target answers. */
  requirement: string
  decisions: HandoffPacket['decisions']
  answerText: string | null
  file: { versionId: string; path: string; sha256: string } | null
}

/** The step actions of comparison runs: off the main line, with titles and update lines but no decision candidates. */
export const COMPARISON_ACTIONS = ['second_opinion', 'review'] as const
/** What a comparison preview starts: a second opinion on an answer or a review of an answer or file. */
export type CompareKind = (typeof COMPARISON_ACTIONS)[number]

/** What a comparison run does: a second opinion, a review, or adopting a review's findings. */
export type ComparisonKind = CompareKind | 'adopt'

/** What a comparison looks at: a run's final answer, or one recorded file version. */
export type CompareTarget = { kind: 'answer'; runId: string } | { kind: 'file'; versionId: string }

/**
 * What a comparison preview sends back: the choice of agent, Chad's note, what he removed, and everything the
 * preview showed, so the start can reject when a kept item no longer matches. answerSha256 is the SHA-256 hex of
 * the answer text the preview showed (null when it showed none).
 */
export interface CompareRequest extends AgentChoice {
  requestId: string
  kind: CompareKind
  target: CompareTarget
  note: string
  removed: { decisionIds: string[]; versionIds: string[] }
  shown: {
    decisions: { id: string; text: string; madeBy: 'chad' | 'generated' }[]
    /** changedSince as the preview showed it: a kept file shown clean that is changed now rejects the start. */
    files: { versionId: string; sha256: string; changedSince: boolean }[]
    answerSha256: string | null
    /** Second opinions: the SHA-256 hex of the question the preview showed (null for reviews). */
    questionSha256: string | null
  }
}

/** One comparison, tied to the step (and its run) that performs it. */
export interface Comparison {
  id: string
  goalId: string
  stepId: string
  /** The comparison run, found through the step. */
  runId: string
  kind: ComparisonKind
  /** The run whose answer is compared; for adopt, the review run. */
  sourceRunId: string | null
  target: CompareTarget
  /** File targets: the SHA-256 the reviewed snapshot hashes to. */
  targetSha256: string | null
  snapshotPath: string | null
  /** The reviewed or answered text as it was at start. */
  answerText: string | null
  /** File targets: the reviewed file's path (absolute); null for answers. */
  targetPath: string | null
  createdAt: string
}
