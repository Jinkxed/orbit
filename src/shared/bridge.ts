import type { Subagent, SubagentPage } from './subagents'
import type { PluginSurfaceBridge } from './plugins/surface'
import type { PluginSettingsBridge } from './plugins/install'
import type { Activities, Preview } from './shell'
import type { TerminalInfo, TerminalKind, TerminalMenuAction } from './terminal'
import type { FileListing } from './files'
import type { Attachment } from './attachments'
import type { ApprovalHookInfo, HookProvider } from './approvalHook'
import type { StorageKind, StorageLocation } from './storage'
import type { DotBriefingApi } from './dotBriefing'
import type { DotStatus } from './dot'
import type { OpenRouterStatus } from './openrouter'
import type { NewShiftItem, ShiftGroup, ShiftItem, ShiftItemPatch, ShiftRun, ShiftsState } from './shifts'
import type { RemoteControlDevices, RemoteControlPairing, RemoteControlProvider, RemoteControlStatus } from './remoteControl'
import type { OutsideApprovalAnswer, OutsideApprovalResult } from './outsideApproval'
import type { ThreadUpdate } from './threadUpdates'
import type { ChildDefaults, NewSession, SessionRef, SessionThread, ThreadToolCall } from './thread'
import type { VoiceBridge } from './voice'
import type { ThemeFiles, WindowGround } from './themes'
import type { CollectionSite } from './siteCollections'
import type { SiteList } from './sites'
import type { SiteGroup, SiteLayout, SitePin } from './siteGroups'
import type { StandingList } from './standing'
import type { AgentActionResult, AgentAuth, AgentDetection, UpdatableProvider } from './agents'
import type { CommandListing, CommandTarget } from './commands'
import type { UsageSnapshot } from './usage'
import type { DiscoveredModels } from './models'
import type { WeekHours } from './schedule'
import type { OrbitNotification, ReleaseNotes, ShownThrough } from './notifications'
import type { SettingKey, WindowSettingKey } from './settingKeys'
import type { MobileSurface } from './mobileBridge'
import type { PortableAgentSurface } from './agentBridge'
import type {
  AnswerResult,
  BoardGroup,
  BoardLayout,
  ChangeEvent,
  CliProvider,
  DeliveryAction,
  GroupSimilarResult,
  NewTodo,
  OutsideRow,
  RenameReach,
  RequestAnswer,
  RowRef,
  SessionStartResult,
  SearchResults,
  SendPreview,
  SendRequest,
  SendResult,
  StartProposal,
  TaskGroup,
  TaskPassRate,
  TaskScreenResult,
  Todo,
  TodoKind,
  TodoPatch,
  TodoSuggestion,
  UpdateState,
  Worktree,
  WorktreeCleanup,
} from './types'

/** The typed surface preload exposes as window.orbit. */
export interface OrbitBridge extends MobileSurface, PortableAgentSurface {
  links?: {
    address(kind: import('./linkedWork').NonSessionKind, key: string): Promise<string>
    key(url: string): Promise<string | null>
    task(id: string): Promise<string | null>
    site?(key: string): Promise<{ key: string; title: string } | null>
    list(url: string): Promise<import('./linkedWork').WorkNeighbor[]>
    change(from: string, to: string, action: 'link' | 'unlink'): Promise<boolean>
    reminders(ids?: string[]): Promise<{ id: string; message: string; dueAt: number; taskId: string | null; link: string }[]>
  }
  tracker?: import('./trackerPermissions').TrackerBridge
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
    /** Supply the stored value when saving a whole record derived from an earlier read. */
    set(key: WindowSettingKey, value: string, expected?: string | null): Promise<void>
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
    briefing?: DotBriefingApi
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
    /** Save work hours and Night shift settings together during setup. */
    saveSchedule(schedule: string, shifts: string): Promise<void>
    /** The groups with their items, the Queued items, the running and past runs. */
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
    /** Acknowledge exactly the outside result shown by the thread. */
    markSeen(id: string, at: number, turnId?: string): Promise<void>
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
    start(input: NewSession): Promise<SessionStartResult>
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
    reply(ref: SessionRef, text: string, images?: Attachment[], command?: string, liveCodex?: boolean): Promise<SessionRef & { savedForRetry?: true }>
    /**
     * Runs a shell command (`!cmd`) in the session's folder through Chad's login shell; starts no turn. It shows in the
     * thread as it runs, and his next reply carries it and its output to the agent. Rejects when the folder is unknown.
     */
    shell(ref: SessionRef, command: string, watched?: boolean): Promise<void>
    dismissCheck(ref: SessionRef, id: string): Promise<void>
    activity(): Promise<Activities>
    /** Only the current short MCP status. No transcript read or provider request. */
    mcpProgress?(runId: string): Promise<ThreadToolCall | null>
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
    changeTitle(collectionKey: string, id: string, title: string, expectedServer: string): Promise<CollectionSite>
    /**
     * Changes a collection site's address. `confirmed` is the user's explicit confirm when the change breaks the old
     * link; without it such a change is refused before it reaches the server. A 'sites' change follows.
     */
    changeAddress(collectionKey: string, id: string, name: string, confirmed: boolean, expectedServer: string): Promise<CollectionSite>
    /** Live groups, their membership, and saved pin keys. */
    layout(): Promise<SiteLayout>
    /** Pins or unpins a stable site key. New pins go last. A 'siteGroups' change follows. */
    pin(key: string, pinned: boolean): Promise<void>
    /** Pinned sites with a current address, in pin order, from the last local listing. */
    pins(): Promise<SitePin[]>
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
    /** Rechecks for newer releases and waits for the latest to be staged before restarting Orbit. */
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
