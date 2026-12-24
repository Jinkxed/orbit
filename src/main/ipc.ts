import { projectApproval } from './tickets/projectApproval'
import { reportingBlock, parseTrackerScope, runTrackerGuidance, runTrackerPolicy, saveEditedPolicy, trackerPolicy } from './tickets/policy'
import { createTrackerWriter } from './tickets/writer'
import { redeemDraft } from './plugins/drafts'
import { sendToTrustedRenderers, trustedHandle } from './trustedIpc'
import { slackScreen } from './managedSlack'
import { ManagedRuns, projectFolder } from './managedRuns'
import { answerStartProposal, onComposerRequests, startProposals } from './managedRequests'
import { PortableAgents, readAgentJson } from './portableAgents'
import { generateReviewer, previewModel, reviewer, testReviewer } from './reviewer'
import { MANAGED_AGENTS_LABEL, parsePortableDefinition, type Revision } from '../shared/portableAgents'
import { writeFileAtomic } from './fsAtomic'
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { BrowserWindow, clipboard, dialog, safeStorage, shell } from 'electron'
import type { IpcMainInvokeEvent, OpenDialogOptions } from 'electron'
import type { DatabaseSync } from 'node:sqlite'
import { clipboardImage, lastScreenshot } from './screenshots'
import { isDelegationStrategy } from '../shared/delegation'
import { guardedPath } from '../shared/folderAccess'
import { APPROVAL_HOOK_KEYS, type HookProvider, isHookProvider } from '../shared/approvalHook'
import type { DotStatus } from '../shared/dot'
import { NO_OPENROUTER, type OpenRouterStatus } from '../shared/openrouter'
import type { OpenRouterService } from './openrouter/service'
import { errorMessage } from '../shared/errors'
import { folderList, folderListJson } from '../shared/extraFolders'
import { isRecord, isStrings } from '../shared/guards'
import { isRemoteControlProvider, type RemoteControlDevices, type RemoteControlPairing, type RemoteControlProvider, type RemoteControlStatus } from '../shared/remoteControl'
import { checkGroupLabel, GROUP_KEYS_MAX, isPinnableKey, isSessionCardKey } from '../shared/board'
import { isOutsideApprovalAnswer } from '../shared/outsideApproval'
import { checkKind } from '../shared/todos'
import { NO_UPDATE } from '../shared/updates'
import { type CliProvider, isCliProvider } from '../shared/types'
import type { ChangeEvent, MobileStatus, NewTodo, OrbitBridge, Provider, RenameReach, RequestAnswer, SendRequest, TodoPatch, Worktree, WorktreeCleanup } from '../shared/types'
import { homeRelative, isObserved } from '../shared/outside'
import { searchFolderPath } from '../shared/search'
import { discover } from './previews'
import { ThreadUpdates } from '../shared/threadUpdates'
import { SCRATCH, sessionFromKey, sessionKey as threadKey, type SessionRef } from '../shared/thread'
import { acceptMessage, isRecorded, sendOrDiscard } from './attachments'
import { mentioned, type UserMessage } from '../shared/attachments'
import { type ApprovalHookPaths, approvalHookInfo, setApprovalHook } from './hooks/approvalHook'
import { chromeInstalled } from './chrome'
import type { ApprovalServer } from './approvals/server'
import { isValidAnswer } from '../shared/answer'
import { transaction } from './store/db'
import { getRun, markOutputSeen, refsOfSession } from './store/runs'
import { boardLayout, joinGroup, leaveGroup, makeGroup, movePin, renameGroup, setPinned, ungroup } from './store/board'
import { joinSiteGroup, leaveSiteGroup, makeSiteGroup, renameSiteGroup, siteLayout, ungroupSites } from './store/siteGroups'
import { renameInOrbit, tellTitleChanges } from './store/sessionTitles'
import { getSetting, setSetting } from './store/settings'
import { isSettingKey, isWindowSettingKey, settingValueFits } from '../shared/settingKeys'
import { goneFolders, listableExtraFolders, validateExtraFolders } from './extraFolders'
import { readThemeFiles, setGround } from './themes'
import { themesDir } from './paths'
import { isStorageKind } from '../shared/storage'
import { storageDir, storageLocations } from './storage'
import { openLink, revealLink } from './fileLinks'
import { isOrbitPage, openExternalUrl, openPrivacySettings } from './navigation'
import type { Updater } from './updater'
import { clearSessionNotices, type Notifications } from './notifications'
import { runLink } from '../shared/orbitLinks'
import { isDismissedSessionLink } from './deepLink'
import type { ReleaseNotes } from '../shared/notifications'
import { type BoardRowOptions, boardRows, dismissOutsideSession, type DotBoard, openWays, runOpenWays } from './outside/file'
import { indexingMessages } from './store/messageIndex'
import { MAX_QUERY, searchPaletteSessions } from './outside/sessionSearch'
import { searchEverything } from './search'
import { worktreeOf } from './outside/worktree'
import { forgetGitPointersIn } from './git/pointer'
import { readWorkFolder } from './git/workFolders'
import { type FolderChecks, macOSBlocks } from './folderGrant'
import { cleanUpWorktree } from './outside/worktreeCleanup'
import { checkFolder } from './folderMatch'
import { listSessionFiles } from './files'
import { checkResend, childDefaults, claudeHandoffRefusal, ownOutsideSession, parseSessionRef, pickedCommand, RecordedReplyError, recentFolders, refuseReplyEarly, replyToSession, resolveCommandTarget, resolveSession, sessionFolder, sessionSubagentPage, sessionSubagents, sessionThread, setSessionExtraFolders, shellKey, startSession, type TypedMessage } from './sessions'
import { parseCommandTarget, type CommandCatalog } from './skills/catalog'
import { oneDiscoveryPerAction } from './skills/discover'
import { ManagedAgentConversation } from './sessionTools/managedAgents'
import { answerTyped } from './typedAnswers'
import { discoverConnectors } from './sessionTools/connectorDiscovery'
import { sessionCapabilities, type DiscoverySources } from './sessionTools/capabilities'
import type { SessionToolsServer } from './sessionTools/server'
import { type OrbitUpdateTools, type ReadUsage, orbitUpdateHandler, sessionToolHandlers } from './sessionTools/tools'
import type { TurnWaits } from './sessionTools/waits'
import type { Reminders } from './reminders'
import type { ShowNotice } from './notices'
import { warmTerminalEnv, type ShellRuns } from './shell'
import { appInstallDeps, appRunCli, type ClaudeAuth, createClaudeAuth, installAgent, runClaude, updateAgent } from './install/agents'
import { type StoppableByKey, stoppableByKey } from './serial'
import { terminalKey } from '../shared/terminal'
import { cleanUpWithTerminals } from './terminal/cleanup'
import type { TerminalManager } from './terminal/manager'
import { EMPTY_COMMAND, type ShellRun } from '../shared/shell'
import type { HeldReplies, SessionsDeps, SessionWatches } from './sessions'
import type { SessionSource } from './outside/sources/types'
import { externalSessionOfRun, getExternalSession, markSeen } from './store/external'
import { dropWorkFoldersIn, setWorkFolder, workFolderOf } from './store/workFolders'
import { acceptSuggestion, dismissSuggestion } from './foryou/ops'
import { closeChecksOfDoneSessions, closeTodo, createTodo, deleteTodo, listTodos, reopenTodo, setSessionDone, todoSource, undoEvent, updateTodo } from './store/todos'
import { type ForYouRunner } from './foryou/runner'
import { SUGGESTED_REPLIES_KEY, housekeepingSetting } from '../shared/housekeeping'
import type { HousekeeperJobs } from './housekeeper-jobs'
import { groupSimilar, screenGroup, sendGroup, sendPreview, type TaskGroupsDeps } from './taskGroups'
import { createTaskGroup, dissolveTaskGroup, getTaskGroup, listTaskGroups, moveTodo, passRate, renameTaskGroup, setTaskGroupExtraFolders, setTaskGroupFolder, TASKS_EXTRA_FOLDERS_KEY, taskExtraFolderDefaults, undoBatch } from './store/taskGroups'
import { isFolder, QUITTING, type RunSupervisor } from './supervisor'
import type { Agents } from './agents'
import type { ModelService } from './models/service'
import type { UsageService } from './usage/service'
import { type AgentActionResult, type DetectedAgents, HIDDEN_KEY, isUpdatable, type UpdatableProvider } from '../shared/agents'
import { PROVIDER_NAME } from '../shared/providerNames'
import type { createHours } from './hours'
import type { SitesHub } from './sites'
import { TITLE_EDIT_MAX } from '../shared/siteCollections'
import { isSiteKey, SITE_GROUP_MAX } from '../shared/siteGroups'
import { openableLink, standingLink, type StandingHub } from './standing'
import { orbitHome } from './paths'
import type { ShiftRunner } from './shifts/runner'
import { addItem, getRun as getShiftRun, groupItems, moveItem, removeItem, renameGroup as renameShiftGroup, shiftsState, updateItem, workspaceReserved } from './store/shifts'
import {
  type NewShiftItem,
  SHIFT_CHECK_CHARS,
  SHIFT_GROUP_NAME_CHARS,
  SHIFT_TASK_CHARS,
  SHIFT_TASK_TOO_LONG,
  type ShiftGroup,
  type ShiftItem,
  type ShiftItemPatch,
  type ShiftRun,
  type ShiftsState,
} from '../shared/shifts'

type Hours = ReturnType<typeof createHours>

export const CHANGE_CHANNEL = 'orbit:change'
/** The longest Tell Tasks message main sends on. */
const MAX_TELL = 4_000

/** What hears every change main broadcasts, beside the windows (onBroadcast). */
const broadcastListeners = new Set<(event: ChangeEvent) => void>()

/** Hears every change main broadcasts, after the windows are told (the dot's updates and Agents entry); answers its removal. */
export function onBroadcast(cb: (event: ChangeEvent) => void): () => void {
  broadcastListeners.add(cb)
  return () => broadcastListeners.delete(cb)
}

export function broadcast(event: ChangeEvent): void {
  sendToTrustedRenderers(CHANGE_CHANNEL, event)
  for (const cb of [...broadcastListeners]) {
    try {
      cb(event)
    } catch (err) {
      console.error(`[orbit] a change listener failed: ${errorMessage(err)}`)
    }
  }
}

/** Tells every window the follow-ups changed; called after any change to a todo or suggestion, Chad's or Tasks'. */
export function notifyTodos(): void {
  broadcast({ kind: 'todos' })
}

const optional = <T>(v: unknown, ok: (v: unknown) => v is T, what: string): T | null | undefined => {
  if (v === undefined || v === null) return v
  if (!ok(v)) throw new Error(`Invalid ${what}`)
  return v
}
const isString = (v: unknown): v is string => typeof v === 'string'

/**
 * A todo patch from the renderer, shape only: text a string, due date a string or null, each optional. The store
 * checks the values. A task moves between groups only through orbit:tasks:move.
 */
function parseTodoPatch(v: unknown): TodoPatch {
  const p = (v ?? {}) as { text?: unknown; dueOn?: unknown; kind?: unknown }
  if (p.text !== undefined && !isString(p.text)) throw new Error('Invalid todo text')
  return { text: p.text, dueOn: optional(p.dueOn, isString, 'due date'), kind: p.kind === undefined ? undefined : checkKind(p.kind) }
}

/** A non-empty string from the renderer, at most `max` long. */
function id(v: unknown, what: string, max = Infinity): string {
  if (typeof v !== 'string' || !v || v.length > max) throw new Error(`Invalid ${what}`)
  return v
}

/** id(), or null for null. */
const optionalText = (v: unknown, what: string, max: number): string | null => (v === null ? null : id(v, what, max))

/** A folder from the renderer: an absolute path, or null for none. */
function parseFolder(v: unknown): string | null {
  if (v === null) return null
  if (typeof v !== 'string' || !isAbsolute(v)) throw new Error('Invalid folder')
  return v
}

/** Why Home's worktree cleanup leaves a shift item's worktree alone (workspaceReserved). */
export const SHIFT_WORKTREE_IN_USE = "This worktree holds a shift's work in progress: stop its run or wait for it to finish"

/** A shift item's task from the renderer: trimmed, not empty, at most SHIFT_TASK_CHARS. */
function shiftTask(v: unknown): string {
  if (typeof v !== 'string') throw new Error('Invalid task')
  const task = v.trim()
  if (!task) throw new Error('Say what to do')
  if (task.length > SHIFT_TASK_CHARS) throw new Error(SHIFT_TASK_TOO_LONG)
  return task
}

/** A shift item's folder from the renderer: an absolute path. */
function shiftFolder(v: unknown): string {
  if (typeof v !== 'string' || !isAbsolute(v)) throw new Error('Choose a folder')
  return v
}

/** A shift item's check from the renderer: one command line, trimmed, at most SHIFT_CHECK_CHARS; empty for none. */
function shiftCheck(v: unknown): string {
  if (typeof v !== 'string' || v.length > SHIFT_CHECK_CHARS) throw new Error('Invalid check')
  if (/[\r\n]/.test(v)) throw new Error('The check is one command line')
  return v.trim()
}

/** A shift item's model or effort from the renderer: a short name, or null for the shift model's. */
const shiftChoice = (v: unknown, what: 'model' | 'effort'): string | null => optionalText(v, what, 200)

/** A shift group's name from the renderer: trimmed, not empty, at most SHIFT_GROUP_NAME_CHARS. */
function shiftName(v: unknown): string {
  if (typeof v !== 'string') throw new Error('Invalid group name')
  const name = v.trim()
  if (!name) throw new Error('Name the group')
  if (name.length > SHIFT_GROUP_NAME_CHARS) throw new Error(`A group name is at most ${SHIFT_GROUP_NAME_CHARS} characters`)
  return name
}

/** A new shift item from the renderer, as a copy of its known fields only, each checked for shape. */
function parseShiftItem(v: unknown): NewShiftItem {
  if (!isRecord(v)) throw new Error('Invalid shift item')
  const delegation = v['delegation']
  if (delegation !== undefined && !isDelegationStrategy(delegation)) throw new Error('Invalid delegation strategy')
  return {
    ...(delegation && { delegation }),
    task: shiftTask(v['task']),
    folder: shiftFolder(v['folder']),
    model: shiftChoice(v['model'], 'model'),
    effort: shiftChoice(v['effort'], 'effort'),
    check: shiftCheck(v['check']),
    sourceRunId: optionalText(v['sourceRunId'], 'source session', 100),
    groupId: optionalText(v['groupId'], 'group', 100),
  }
}

/** An edit to a shift item from the renderer: only the fields it names, each checked as parseShiftItem checks it. */
function parseShiftPatch(v: unknown): ShiftItemPatch {
  if (!isRecord(v)) throw new Error('Invalid edit')
  const patch: ShiftItemPatch = {}
  if (v['task'] !== undefined) patch.task = shiftTask(v['task'])
  if (v['folder'] !== undefined) patch.folder = shiftFolder(v['folder'])
  if (v['model'] !== undefined) patch.model = shiftChoice(v['model'], 'model')
  if (v['effort'] !== undefined) patch.effort = shiftChoice(v['effort'], 'effort')
  if (v['check'] !== undefined) patch.check = shiftCheck(v['check'])
  return patch
}

/** A list of ids from the renderer: non-empty strings. */
function parseIds(v: unknown, what: string): string[] {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && x !== '')) throw new Error(`Invalid ${what}`)
  return v as string[]
}

/** The screens the send dialog showed, by task id: string ids only, kept in a map with no prototype. */
function parseScreens(v: unknown): Record<string, string> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('Invalid screens')
  const out: Record<string, string> = Object.create(null)
  for (const [todoId, screenId] of Object.entries(v)) {
    if (typeof screenId !== 'string') throw new Error('Invalid screens')
    out[todoId] = screenId
  }
  return out
}

/**
 * Screen and send's request from the renderer, shape only. The choice keeps just the agent fields (nothing else a new
 * session takes, such as a parent, rides along); sendGroup checks the provider, model, effort, speed and permission
 * profile (parseNewSession) before anything starts.
 */
function parseSendRequest(v: unknown): SendRequest {
  const r = (v ?? {}) as Record<string, unknown>
  if (typeof r['groupId'] !== 'string' || !r['groupId']) throw new Error('Invalid task group')
  const c = r['choice']
  if (typeof c !== 'object' || c === null) throw new Error('Invalid agent choice')
  const { provider, model, effort, fast } = c as Record<string, unknown>
  return {
    groupId: r['groupId'],
    todoIds: parseIds(r['todoIds'], 'tasks'),
    held: parseIds(r['held'], 'held tasks'),
    folder: parseFolder(r['folder']),
    extraFolders: folderList(r['extraFolders']),
    screens: parseScreens(r['screens']),
    choice: { provider, model, effort, fast } as SendRequest['choice'],
    permissionProfile: r['permissionProfile'] as SendRequest['permissionProfile'],
  }
}

/**
 * Sends a session's new name on to its provider app, recording how that stands in its sync. `orbitOnly`, with why: the
 * app takes no renames from Orbit, or has no copy of the session to rename (a Claude session with no desktop id).
 */
export type PushRename = (provider: Provider, nativeRef: string) => Promise<RenameReach>

/** A new todo from the renderer, shape only: a string text plus the patch fields. */
function parseNewTodo(v: unknown): NewTodo {
  const text = (v as { text?: unknown } | null)?.text
  if (!isString(text)) throw new Error('Invalid todo text')
  const { dueOn, kind } = parseTodoPatch(v)
  return { text, dueOn, kind }
}

/** What Settings > Providers > Phone reads from main: each provider's phone connection, and Codex's phones. */
export interface RemoteControlService {
  status(provider: RemoteControlProvider): RemoteControlStatus
  devices(): Promise<RemoteControlDevices | null>
  pair(): Promise<RemoteControlPairing>
}

export interface IpcOptions {
  /** Agent detection: the launch one, and Check again. */
  agents: Pick<Agents, 'detect'> & Partial<Pick<Agents, 'current'>>
  /** The terminal's environment is in (PATH included): agent detection waits for this alone, not for `ready`. */
  env?: Promise<unknown>
  /** The launch's start (see registerIpc). Without one nothing waits, and no window is told anything at its end. */
  ready?: Promise<unknown>
  /** `readUsage`: reads named sessions' usage up to now (SessionWatcher.readUsage), for session_cost. */
  outside?: { scan(): Promise<unknown>; sources: SessionSource[]; replies: Pick<SessionsDeps, 'live' | 'codexQueue' | 'deliveries' | 'codexTerminal' | 'codexResume'>; readUsage: ReadUsage }
  forYou?: () => Pick<ForYouRunner, 'tell' | 'status' | 'resume'> | undefined
  /** The Agents tab's hub, once the launch has made it; before that the tab lists nothing. */
  standing?: () => StandingHub | undefined
  /** The Sites tab's hub, once the launch made it. */
  sites?: () => SitesHub | undefined
  watches?: Pick<SessionWatches, 'watch' | 'unwatch'>
  /** Where the approval hooks live, once the launch knows (its start); null in a launch that does not manage them. */
  hookPaths?: () => ApprovalHookPaths | null
  held?: HeldReplies
  /** Whether a new Managed turn may start as the app closes. */
  quitting?: () => boolean
  /** Whether a provider can take a held reply now (SessionsDeps.providerShown). */
  providerShown?: (provider: Provider) => boolean
  approvals?: Pick<ApprovalServer, 'answer' | 'full' | 'forSession' | 'waiting'> | null
  /**
   * The `orbit` MCP server's socket end, whose tools are bound here once the sessions are, and the side session waits
   * they block in, told of run changes by the supervisor's owner.
   */
  sessionTools?: Pick<DiscoverySources, 'updater' | 'linear'> & {
    server: Pick<SessionToolsServer, 'bind'>
    waits: TurnWaits
    reminders?: Reminders
    updates?: OrbitUpdateTools
  }
  /** Tickets confirmed by the native writer refresh just their owning sessions. */
  onTrackerTickets?(refs: import('./store/scans').SessionRef[]): void
  /** Shows a session's notification (the notify tool); without it, notify says Orbit cannot show notifications. */
  showNotice?: ShowNotice
  pushRename?: PushRename
  shells?: ShellRuns
  /** The sessions' terminals: those in a worktree end before it is removed, and a session marked done closes its idle ones. */
  terminals?: Pick<TerminalManager, 'closeInside' | 'closeIdle'> & Partial<Pick<TerminalManager, 'roots' | 'activity'>>
  /** The composer's `/` menu, and which command Chad's typed message calls; without it, the menu is unavailable and messages are text. */
  commands?: Pick<CommandCatalog, 'list' | 'call'> & Partial<Pick<CommandCatalog, 'skillHint'>>
  /**
   * Records the guarded folder a path is in as granted (FolderGrants.grant), once Chad's own action got into it: a root
   * the thread view's folder check opened, a folder marking a card done read. Without it, none is.
   */
  grantFolder?: (path: string) => void
  /** The guarded folder checks (macOSBlocks), shared with the run hook that checks a folder a run got into. */
  folderChecks?: FolderChecks
  mobile?: () => { status(): MobileStatus; act: OrbitBridge['mobile']['act'] } | undefined
  /**
   * Each provider's phone connection (Settings > Providers > Phone): its status, and Codex's paired phones and pairing
   * codes. Without it every provider reads as off and Codex has no phones.
   */
  remoteControl?: RemoteControlService
  /**
   * The ChatGPT dot (experimental): where it stands, a fresh look for it, its delegated tasks as the board shows them,
   * and every task id it named this launch (DotWiring.taskIds: a row of one is the dot's own work, connected or not).
   * Without it the dot reads as off.
   */
  dot?: { status(): DotStatus; refresh(): Promise<DotStatus>; board?(): DotBoard | null; taskIds?(): ReadonlySet<string> }
  /**
   * OpenRouter's key and spend (Settings > Providers). Without it OpenRouter reads as having no key, and a key cannot be
   * saved.
   */
  openrouter?: Pick<OpenRouterService, 'status' | 'refresh' | 'saveKey' | 'removeKey'>
  routerAvailable?: () => boolean
  /**
   * Shifts (the Shifts page, Add to a shift, a thread's shift link): its runner starts and stops runs, and `changed`
   * tells the page and the board rows an edit landed. Without it groups and items can still be read and edited, but
   * nothing starts.
   */
  shifts?: { runner: Pick<ShiftRunner, 'start' | 'stop'>; changed(): void }
  /** Shows the session an orbit:// link in a message names (DeepLinks.follow); without it such a link fails to open. */
  openSession?: (url: string) => void
  /** A setting Chad changed, after it is stored and broadcast (showing a hidden provider reads its usage and models). */
  onSetting?: (key: string) => void
  /** Check again finished its fresh detection, before it is answered (usage and models are read again for what it found). */
  onAgentsChecked?: () => void
  /**
   * The installs and Claude Code's sign-in Orbit runs, each with a Stop (orbit:agents:stop);
   * the app's quit stops every one (stopAll), killing their process groups. A new set when none is given.
   */
  agentRuns?: StoppableByKey<string>
  /** Claude Code's sign-in; without one, `claude` itself, its status reads run in `agentRuns`. */
  claudeAuth?: ClaudeAuth
  /**
   * Installs an agent CLI, `detect` being a fresh detection and `stop` its Stop; without one, installAgent with the
   * app's deps.
   */
  install?: (provider: CliProvider, detect: () => Promise<DetectedAgents>, stop: AbortSignal) => Promise<AgentActionResult>
  /** Updates an installed agent CLI by its own `update` command, `stop` being its Stop; without one, updateAgent with the app's deps. */
  update?: (provider: UpdatableProvider, stop: AbortSignal) => Promise<AgentActionResult>
  /** An update from Orbit worked: that CLI's models are read again. */
  onAgentUpdated?: (provider: UpdatableProvider) => void
  /** The installed Claude Code's version as orbit:claude:version just read it (the models read Claude again on a new one). */
  onClaudeVersion?: (version: string | null) => void
}

const paletteSearches = stoppableByKey<Electron.WebContents>()
const threadUpdates = new WeakMap<Electron.WebContents, ThreadUpdates>()

/** A reload or renderer crash leaves the window alive. In-flight reads belong to the discarded page. */
export function forgetThreadUpdates(contents: Electron.WebContents) {
  paletteSearches.stop(contents)
  threadUpdates.get(contents)?.clear()
  threadUpdates.delete(contents)
}

/**
 * Registers every orbit:* handler. Each mutation broadcasts a change event after it succeeds. A call waits for `ready`
 * (the launch's start: the terminal's environment in, last time's runs checked), so the window can open first, nothing
 * acts on a run before it is settled, and a new channel waits unless it is registered otherwise. Two kinds answer
 * sooner: a channel registered with `early`, and orbit:agents:detect, the one bare handler, which waits for the
 * terminal's environment alone.
 */
export function registerIpc(
  db: DatabaseSync,
  supervisor: RunSupervisor,
  jobs: Pick<HousekeeperJobs, 'housekeeper' | 'limited'> & Partial<Pick<HousekeeperJobs, 'replies'>>,
  {
    agents,
    env = Promise.resolve(),
    ready: launch,
    // No watcher and no sources: no records to read, so session_cost's read reads nothing.
    outside = { scan: async () => 0, sources: [], replies: {}, readUsage: async () => {} },
    forYou = () => undefined,
    standing = () => undefined,
    sites = () => undefined,
    watches,
    hookPaths = () => null,
    held,
    providerShown,
    quitting = () => false,
    approvals = null,
    sessionTools,
    showNotice,
    onTrackerTickets,
    pushRename = async () => ({ orbitOnly: false }),
    shells,
    terminals,
    commands,
    grantFolder = () => {},
    folderChecks = macOSBlocks(),
    onSetting,
    onAgentsChecked,
    agentRuns = stoppableByKey<string>(),
    claudeAuth = createClaudeAuth(runClaude, agentRuns),
    install = (provider, detect, stop) => installAgent(provider, appInstallDeps(detect, (path) => shell.trashItem(path)), stop),
    update = (provider, stop) => updateAgent(provider, appRunCli, stop),
    onAgentUpdated,
    onClaudeVersion,
    mobile,
    remoteControl,
    dot,
    openrouter,
    routerAvailable,
    shifts,
    openSession = () => {
      throw new Error('Orbit cannot open sessions from links here')
    },
  }: IpcOptions,
) {
  // A session with a tool approval open in Orbit shows Needs you on the board.
  const approvalFor = approvals ? (provider: Provider, ref: string) => approvals.forSession(provider, ref)[0] : undefined
  // Every board read: open approvals, the dot's tasks while it is connected, and every task id it named this launch, the
  // same set Orbit's updates to the dot read (so the board's rows and the updates' agree on the dot's own work).
  const rowOptions = (): BoardRowOptions => ({ approvalFor, dot: dot?.board?.() ?? null, ...(dot?.taskIds ? { dotTaskIds: dot.taskIds() } : {}) })
  // Registered with no launch to wait for (a test that is not about one), nothing waits.
  const ready = launch ?? Promise.resolve()
  const handle = (channel: string, fn: (e: IpcMainInvokeEvent, ...args: never[]) => unknown) =>
    trustedHandle(channel, fn, ready)
  /** The event each early channel names (one per kind), told to every window when `ready` settles. */
  const rereads = new Map<ChangeEvent['kind'], ChangeEvent>()
  /**
   * A channel that answers before `ready`, so the window paints at once with what the last quit left. Only for a read
   * of the database, of Orbit's own theme files and of what openOrbit built (the session sources' links, the open
   * approvals) that writes nothing, starts nothing, looks up no CLI, reads no provider's record and touches no adapter
   * or supervisor state. `reread` is the change event that makes a page read the channel again: what the launch settled
   * (a run's status, a field read from the terminal's environment) then replaces what the page read before. A channel
   * the launch changes nothing of names none.
   */
  const early = (channel: string, fn: (e: IpcMainInvokeEvent, ...args: never[]) => unknown, reread?: ChangeEvent) => {
    if (reread) rereads.set(reread.kind, reread)
    trustedHandle(channel, fn)
  }
  // Told however the launch ends: one that fails may have settled some runs before it threw, and the windows show
  // those too.
  const tellRereads = (): void => rereads.forEach((event) => broadcast(event))
  void launch?.then(tellRereads, tellRereads)
  // The launch, as a page follows it: answers once `ready` settles, or fails with it.
  handle('orbit:launched', () => {})

  async function chooseFolder(e: IpcMainInvokeEvent, props: OpenDialogOptions) {
    const win = BrowserWindow.fromWebContents(e.sender)
    const result = win ? await dialog.showOpenDialog(win, props) : await dialog.showOpenDialog(props)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  }

  handle('orbit:screenshots:hasClipboardImage', () => clipboard.has('image/png'))
  handle('orbit:screenshots:read', () => clipboardImage(clipboard))
  handle('orbit:screenshots:last', (e) => {
    const desktop = guardedPath('~/Desktop', homedir())
    return lastScreenshot(desktop, () => chooseFolder(e, {
      properties: ['openDirectory'],
      defaultPath: desktop,
      message: 'Choose your Desktop folder so Orbit can find your latest screenshot.',
      buttonLabel: 'Choose Desktop',
    }))
  })

  /** A write that tells every window `event` once it succeeds. */
  const mutate = <A extends unknown[], R>(channel: string, fn: (...args: A) => R, event: ChangeEvent) =>
    handle(channel, (_e, ...args) => {
      const result = fn(...(args as unknown as A))
      broadcast(event)
      return result
    })
  const board: ChangeEvent = { kind: 'board' }
  // The launch may have reconciled any rows since the page made its early reads.
  const outsideChanged: ChangeEvent = { kind: 'outside' }
  // Where Chad's typed text enters main, it is classified once, against the list the composer's `/` menu showed for the
  // same target (or, for a name not on it, that list once Antigravity's stale skill verdicts are refreshed:
  // CommandCatalog.call); no later layer looks it up again. Messages Orbit builds itself are never marked.
  // A message whose command a menu row completed (`picked`) and that no longer calls it (gone since) is refused, never
  // sent as text; words typed without the menu are classified alone. The `/name` words anywhere in it are kept too
  // (mentioned), read from Chad's words before any context (carried shell output) joins them.
  const typed: TypedMessage = async (target, message, picked) => {
    const command = commands ? await commands.call(target, message.text) : null
    if (picked !== undefined && command?.name !== picked) throw new Error(`The command /${picked} is no longer available here`)
    return mentioned(command ? { ...message, command } : { ...message, composerRequest: message.text })
  }

  /**
   * A plain yes or no Chad types while run `runId` waits on him answers what it waits on, as his click would, and is not
   * sent (typedAnswers). Only his composer messages come here: a command or an image makes it more than an answer.
   */
  const answeredTyped = async (runId: string | undefined, message: UserMessage, picked: string | undefined) =>
    runId !== undefined && picked === undefined && !message.images.length && await answerTyped({
      db,
      answerManaged: (id, request, accept) => managedConversation.answer(id, request, accept),
      answerPending: (pendingId, answer) => supervisor.answer(pendingId, answer),
    }, runId, message.text)

  // The supervisor claims the request atomically, so the CLI gets one answer however many arrive.
  handle('orbit:pending:answer', (_e, pendingId: string, answer: RequestAnswer) => {
    if (!isValidAnswer(answer)) throw new Error('Invalid answer')
    return supervisor.answer(pendingId, answer)
  })

  // A writer-held refusal, a Stop's once the run recorded the message, and a dot's failed send come after the record, so
  // its images stay with it.
  handle('orbit:runs:continue', (_e, runId: string, text: unknown, images: unknown, command: unknown) => oneDiscoveryPerAction(async () => {
    const picked = pickedCommand(command)
    const message = await acceptMessage(text, images)
    if (await answeredTyped(runId, message, picked)) return
    return sendOrDiscard(message, async () => supervisor.continueRun(runId, await typed({ runId }, message, picked)), isRecorded)
  }))
  handle('orbit:runs:interrupt', (_e, runId: string) => supervisor.interrupt(runId))
  handle('orbit:runs:setFast', (_e, runId: unknown, fast: unknown) => {
    if (typeof runId !== 'string' || !runId) throw new Error('Invalid run')
    if (typeof fast !== 'boolean') throw new Error('Invalid fast mode')
    supervisor.setFast(runId, fast)
  })
  handle('orbit:runs:setEffort', (_e, runId: unknown, effort: unknown) => {
    if (typeof runId !== 'string' || !runId) throw new Error('Invalid run')
    if (typeof effort !== 'string' || !effort) throw new Error('Invalid effort')
    return supervisor.setEffort(runId, effort)
  })
  handle('orbit:runs:setModel', (_e, runId: unknown, model: unknown) => {
    if (typeof runId !== 'string' || !runId) throw new Error('Invalid run')
    if (typeof model !== 'string' || !model) throw new Error('Invalid model')
    return supervisor.setModel(runId, model)
  })
  // The supervisor claims the delivery before sending, so "Send again" sends once however many calls arrive.
  handle('orbit:runs:resolveDelivery', async (_e, runId: unknown, action: unknown, deliverySeq: unknown) => {
    if (typeof runId !== 'string' || !runId) throw new Error('Invalid run')
    if (action !== 'resend' && action !== 'dismiss') throw new Error('Invalid delivery action')
    if (deliverySeq !== undefined && !Number.isSafeInteger(deliverySeq)) throw new Error('Invalid delivery')
    if (action === 'resend') await checkResend(sessions, runId)
    return supervisor.resolveDelivery(runId, action, deliverySeq as number | undefined)
  })
  handle('orbit:runs:markSeen', (_e, runId: string) => {
    if (markOutputSeen(db, runId)) broadcast({ kind: 'sessions', runIds: [runId] })
  })

  const tracker = createTrackerWriter({
    db, readUsage: outside.readUsage, changed: onTrackerTickets,
    seal: (key) => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Unlock the macOS Keychain to connect Linear.')
      return safeStorage.encryptString(key)
    },
    unseal: (key) => {
      try { return safeStorage.decryptString(Buffer.from(key)) }
      catch { throw new Error('Orbit could not read the Linear key from the macOS Keychain.') }
    },
    confirm: async ({ action, workspace, account, team, ticket, description, includesEstimate }, signal) => {
      const verb = action === 'create' ? 'Create' : 'Complete'
      const { response } = await dialog.showMessageBox({
        type: 'question', message: `${verb} a Linear ticket?`,
        detail: `${workspace} / ${team} as ${account}\n\n${ticket}` +
          (description ? '\n\n' + description : '') + (includesEstimate ? '\n\nOrbit will also post the estimated API list-price cost if permission remains active.' : ''),
        buttons: [verb, 'Cancel'], defaultId: 1, cancelId: 1, signal,
      })
      return response === 0
    },
  })
  handle('orbit:tracker:policy', (_e, scope: unknown) => trackerPolicy(db, parseTrackerScope(scope)))
  handle('orbit:tracker:savePolicy', (_e, rawScope: unknown, raw: unknown, original: unknown) => {
    return saveEditedPolicy(db, parseTrackerScope(rawScope), raw, original)
  })
  handle('orbit:tracker:connection', () => tracker.status())
  handle('orbit:tracker:connect', (_e, key: unknown) => tracker.connect(key))
  handle('orbit:tracker:disconnect', () => tracker.disconnect())
  handle('orbit:tracker:completedStates', (_e, team: unknown) => tracker.completedStates(team))

  // Settings and theme files answer at once, not after the launch check: the renderer reads its theme before first
  // paint, and neither depends on runs. Only keys Orbit knows (settingKeys.ts): the window reads any of them, and writes
  // only those it owns, each value in its key's shape; anything else is refused before the store is touched.
  early('orbit:settings:get', (_e, key: unknown) => {
    if (!isSettingKey(key)) throw new Error('Unknown setting')
    return getSetting(db, key)
  })
  handle('orbit:settings:set', (_e, key: unknown, value: unknown) => {
    if (!isSettingKey(key)) throw new Error('Unknown setting')
    if (!isWindowSettingKey(key)) throw new Error(`Orbit's window cannot change setting ${key}`)
    if (!settingValueFits(key, value)) throw new Error(`Invalid value for setting ${key}`)
    if (housekeepingSetting(key) && getSetting(db, key) !== value) jobs.replies?.clear(key !== SUGGESTED_REPLIES_KEY)
    setSetting(db, key, value)
    broadcast({ kind: 'settings', key })
    onSetting?.(key)
  })
  // Agent detection answers at once too: setup decides from it before the board opens.
  // Detection reads PATH, so it waits for the terminal's environment; not for the check of last time's runs.
  // Check again (fresh) also reads usage and models again, for the providers it found (onAgentsChecked).
  // Claude Code's sign-in status is read once and kept (a process start each read) until a sign-in or a fresh detection.
  const detectFresh = () => {
    claudeAuth.forget()
    return agents.detect(true)
  }
  trustedHandle('orbit:agents:detect', async (_e, fresh: unknown) => {
    await env
    if (fresh !== true) return agents.detect(false)
    const detection = await detectFresh()
    onAgentsChecked?.()
    return detection
  })
  // Installing an agent CLI from Orbit (setup, Settings > Providers): one per provider at a time, a second call joining
  // the first. It ends with a fresh detection, so it also reads usage and models again (onAgentsChecked). An install and
  // Claude Code's sign-in each have a Stop (orbit:agents:stop), after which a new call starts afresh.
  const providerArg = (p: unknown): CliProvider => {
    if (!isCliProvider(p)) throw new Error('Invalid provider')
    return p
  }
  // An install and an update both rewrite the CLI, so they share one run per provider: either started while the other
  // runs joins it, rather than two writing the same files at once.
  const cliKey = (provider: CliProvider) => `cli:${provider}`
  handle('orbit:agents:install', (_e, p: unknown) => {
    if (quitting()) throw new Error(QUITTING)
    const provider = providerArg(p)
    return agentRuns.run(cliKey(provider), async (stop) => {
      const result = await install(provider, async () => (await detectFresh()).detected, stop)
      onAgentsChecked?.()
      return result
    })
  })
  // Updating an installed agent CLI (Settings > Providers' Update), in the same run as an install, with the same Stop. One
  // that worked reads that CLI's models again. Codex has none: the ChatGPT app keeps its bundled CLI current.
  handle('orbit:agents:update', (_e, p: unknown) => {
    if (quitting()) throw new Error(QUITTING)
    const provider = providerArg(p)
    if (!isUpdatable(provider)) throw new Error(`${PROVIDER_NAME[provider]} updates with its own app`)
    return agentRuns.run(cliKey(provider), async (stop) => {
      const result = await update(provider, stop)
      if (result.ok) onAgentUpdated?.(provider)
      return result
    })
  })
  handle('orbit:agents:claudeAuth', () => claudeAuth.status())
  handle('orbit:agents:claudeSignIn', () => {
    if (quitting()) throw new Error(QUITTING)
    return agentRuns.run('signIn:claude', (stop) => claudeAuth.signIn(stop))
  })
  handle('orbit:agents:stop', (_e, p: unknown) => {
    const provider = providerArg(p)
    agentRuns.stop(cliKey(provider))
    agentRuns.stop(`signIn:${provider}`)
  })
  // Theme files from ORBIT_HOME/themes, checked; the renderer registers them beside the built-in themes.
  early('orbit:themes:list', () => readThemeFiles(themesDir()))
  handle('orbit:themes:setGround', (_e, ground: unknown) => setGround(db, ground))
  // A provider's approval hook toggle installs or removes Orbit's entries in that provider's user settings first,
  // saved only once that worked. Without hook paths (a launch with ORBIT_HOME overridden) it only saves the setting,
  // and both calls answer null.
  const hookProviderArg = (p: unknown): HookProvider => {
    if (!isHookProvider(p)) throw new Error('Invalid provider')
    return p
  }
  handle('orbit:chrome:installed', () => chromeInstalled())
  handle('orbit:approvalHook:set', async (_e, p: unknown, on: unknown) => {
    const which = hookProviderArg(p)
    if (typeof on !== 'boolean') throw new Error('Invalid approval hook choice')
    const result = await setApprovalHook(db, which, on, hookPaths())
    broadcast({ kind: 'settings', key: APPROVAL_HOOK_KEYS[which] })
    return result
  })
  handle('orbit:approvalHook:status', (_e, p: unknown) => {
    const paths = hookPaths()
    return paths ? approvalHookInfo(hookProviderArg(p), paths) : null
  })
  handle('orbit:mobile:status', (): MobileStatus => mobile?.()?.status() ?? { state: 'unavailable', revision: 0 })
  handle('orbit:mobile:act', (_e, action: unknown, revision: unknown) => {
    const controller = mobile?.()
    if (!controller) throw new Error('iPhone pairing is unavailable in this build.')
    if ((action !== 'pair' && action !== 'reconnect' && action !== 'cancel' && action !== 'revoke' &&
         action !== 'enableControls' && action !== 'disableControls') ||
        typeof revision !== 'number' || !Number.isSafeInteger(revision)) throw new Error('Invalid mobile action')
    return controller.act(action, revision)
  })
  // Settings > Providers > Phone. The renderer names a provider, never anything else.
  handle('orbit:remoteControl:status', (_e, p: unknown): RemoteControlStatus => {
    if (!isRemoteControlProvider(p)) throw new Error('Invalid provider')
    return remoteControl ? remoteControl.status(p) : { state: 'off' }
  })
  handle('orbit:remoteControl:devices', () => (remoteControl ? remoteControl.devices() : null))
  handle('orbit:remoteControl:pair', () => {
    if (!remoteControl) throw new Error('Codex is not available, so there is no phone to pair.')
    return remoteControl.pair()
  })
  // Settings > Experimental, the picker and the dot's thread: where the dot stands.
  handle('orbit:dot:status', (): DotStatus => (dot ? dot.status() : { state: 'off' }))
  handle('orbit:dot:refresh', (): DotStatus | Promise<DotStatus> => (dot ? dot.refresh() : { state: 'off' }))
  // Settings > Providers' OpenRouter band. The key comes in here and never goes back out; it is never in an error.
  handle('orbit:openrouter:status', (): OpenRouterStatus | Promise<OpenRouterStatus> => (openrouter ? openrouter.status() : NO_OPENROUTER))
  handle('orbit:openrouter:refresh', (): OpenRouterStatus | Promise<OpenRouterStatus> => (openrouter ? openrouter.refresh() : NO_OPENROUTER))
  handle('orbit:openrouter:saveKey', (_e, key: unknown) => {
    // Far longer than any key: refused before it is trimmed or matched.
    if (typeof key !== 'string' || key.length > 1000) throw new Error('Invalid OpenRouter key')
    if (!openrouter) throw new Error('OpenRouter is not available in this launch')
    return openrouter.saveKey(key)
  })
  handle('orbit:openrouter:removeKey', (): OpenRouterStatus | Promise<OpenRouterStatus> => (openrouter ? openrouter.removeKey() : NO_OPENROUTER))
  // Shifts. Input is checked for shape here (parseShiftItem, parseShiftPatch, shiftName); the store and the runner check
  // what it says (a group that is gone, an item that already ran, a group with nothing in it).
  const runnerOrThrow = () => {
    if (!shifts) throw new Error('Shifts are not available in this launch')
    return shifts.runner
  }
  const shiftId = (v: unknown): string => id(v, 'shift id', 100)
  /** An edit landed: the Shifts page reads its state again, and the board rows their shift links. */
  const shiftEdited = <T>(result: T): T => {
    if (shifts) shifts.changed()
    else broadcast({ kind: 'shifts' })
    return result
  }
  handle('orbit:shifts:state', (): ShiftsState => shiftsState(db))
  handle('orbit:shifts:run', (_e, runId: unknown): ShiftRun | null => getShiftRun(db, shiftId(runId)))
  handle('orbit:shifts:add', (_e, item: unknown): ShiftItem => {
    const input = parseShiftItem(item)
    if (input.sourceRunId !== null && !getRun(db, input.sourceRunId)) throw new Error('The session it was added from is gone')
    return shiftEdited(addItem(db, input))
  })
  handle('orbit:shifts:update', (_e, itemId: unknown, patch: unknown) => shiftEdited(updateItem(db, shiftId(itemId), parseShiftPatch(patch))))
  handle('orbit:shifts:remove', (_e, itemId: unknown) => shiftEdited(removeItem(db, shiftId(itemId))))
  handle('orbit:shifts:move', (_e, itemId: unknown, groupId: unknown) =>
    shiftEdited(moveItem(db, shiftId(itemId), groupId === null ? null : shiftId(groupId))),
  )
  handle('orbit:shifts:group', (_e, name: unknown, itemIds: unknown): ShiftGroup =>
    shiftEdited(groupItems(db, shiftName(name), parseIds(itemIds, 'item ids').map(shiftId))),
  )
  handle('orbit:shifts:rename', (_e, groupId: unknown, name: unknown) => shiftEdited(renameShiftGroup(db, shiftId(groupId), shiftName(name))))
  handle('orbit:shifts:start', (_e, groupId: unknown): ShiftRun => runnerOrThrow().start(shiftId(groupId)))
  handle('orbit:shifts:stop', (_e, runId: unknown) => runnerOrThrow().stop(shiftId(runId)))
  // Settings > Export. The renderer names a kind, never a path; main opens only the folders it knows.
  handle('orbit:storage:locations', () => storageLocations())
  handle('orbit:storage:reveal', async (_e, kind: unknown) => {
    if (!isStorageKind(kind)) throw new Error(`Unknown storage location: ${JSON.stringify(kind)}`)
    const failed = await shell.openPath(storageDir(kind))
    if (failed) throw new Error(failed)
  })
  // An answer to a tool approval an outside session waits on, written back to its hook, and the whole input of one
  // whose preview is cut. Without the approval socket (a launch that does not manage the hooks) there is none.
  handle('orbit:approvals:answer', (_e, approvalId: unknown, answer: unknown, sawFull: unknown) => {
    if (typeof approvalId !== 'string' || !isOutsideApprovalAnswer(answer)) throw new Error('Invalid approval answer')
    return approvals ? approvals.answer(approvalId, answer, sawFull === true) : { ok: false, reason: 'gone' }
  })
  handle('orbit:approvals:full', (_e, approvalId: unknown) => {
    if (typeof approvalId !== 'string') throw new Error('Invalid approval')
    return approvals ? approvals.full(approvalId) : null
  })

  // Early, with one field that is not the database's: a row's worktree, which before the terminal's environment is in
  // may be named another way for those seconds (see worktreeOf). orbit:sessions:list builds its rows the same way.
  early('orbit:outside:list', (_e, ids?: unknown) => boardRows(db, outside.sources, {
    ...rowOptions(), only: 'outside', outsideIds: ids === undefined ? undefined : parseIds(ids, 'outside ids'),
  }), outsideChanged)
  // Dismissal also rehomes children on either list and can change which todo sources still open.
  handle('orbit:outside:dismiss', (_e, sessionId: unknown) => {
    dismissOutsideSession(db, id(sessionId, 'session'))
    broadcast(board)
    broadcast({ kind: 'outside' })
  })
  const removeNotices = (session: Parameters<typeof runLink>[0]) => {
    const link = runLink(session)
    return link && clearSessionNotices(db, link)
  }
  const clearNotices = (session: Parameters<typeof runLink>[0]) => {
    if (removeNotices(session)) broadcast({ kind: 'notifications' })
  }
  handle('orbit:sessions:clearNotices', (_e, ref: unknown) => {
    const resolved = resolveSession(db, parseSessionRef(ref))
    clearNotices('run' in resolved ? resolved.run : resolved.outside)
  })
  // Opens a session in its own app: the link is built here by its source from stored ids (claude:// or codex://
  // only), never taken from the renderer. A session that only resumes in a terminal has no app to open. A run (a
  // run's card, or a filed session's thread view) opens the same way, by its provider and native ref.
  handle('orbit:outside:open', async (_e, sessionId: unknown) => {
    const sid = id(sessionId, 'session')
    const session = getExternalSession(db, sid)
    if (!session) {
      const run = getRun(db, sid)
      const url = run ? runOpenWays(outside.sources, run).url : null
      if (!run || !url) throw new Error('This session has no app to open it in.')
      // A Claude session goes to the Claude app to continue there, so one process writes it at a time (claudeHandoffRefusal),
      // and once the app took the link, Orbit's own idle process for it lets go, as when another process takes it over.
      // A Codex thread is shared with its app by design: nothing lets go.
      const refused = claudeHandoffRefusal(run, externalSessionOfRun(db, run.id))
      if (refused) throw new Error(refused)
      await shell.openExternal(url)
      if (run.provider === 'claude') supervisor.releaseWhenIdle(run.id)
      clearNotices(run)
      if (markOutputSeen(db, run.id)) broadcast({ kind: 'sessions', runIds: [run.id] })
      return
    }
    const url = openWays(outside.sources, session).url
    if (!url) throw new Error('This session has no app to open it in.')
    await shell.openExternal(url)
    clearNotices(session)
    markSeen(db, session.id)
    broadcast({ kind: 'outside', outsideIds: [session.id] })
  })
  handle('orbit:outside:setDone', (_e, sessionId: unknown, done: unknown) => {
    // Its checks close with it (or reopen): Tasks and the cards then reload.
    if ((setSessionDone(db, { type: 'outside', id: id(sessionId, 'session') }, done === true) ?? 0) > 0) notifyTodos()
    broadcast({ kind: 'outside', outsideIds: [sessionId as string] })
    if (done === true) onSessionsDone([{ type: 'outside', id: sessionId as string }])
  })
  handle('orbit:outside:scan', async () => {
    await outside.scan()
  })
  // Chad's board arrangement: groups of session cards and pins. Key formats and labels are checked here; the store
  // checks the rest (a group's cards, that a group is live, that a card is pinned). Keys and groups are capped in size.
  const KEY_MAX = 512
  const keyOf =
    (check: (key: string) => boolean, what: string) =>
    (v: unknown): string => {
      if (typeof v !== 'string' || v.length > KEY_MAX || !check(v)) throw new Error(`Invalid ${what}`)
      return v
    }
  const sessionKey = keyOf(isSessionCardKey, 'session card')
  const pinnableKey = keyOf(isPinnableKey, 'card')
  early('orbit:board:layout', () => boardLayout(db), board)
  mutate(
    'orbit:board:group',
    (keys: unknown, label: unknown) => {
      if (!Array.isArray(keys) || keys.length > GROUP_KEYS_MAX) throw new Error('Invalid session cards')
      return makeGroup(db, keys.map(sessionKey), checkGroupLabel(label))
    },
    board,
  )
  mutate('orbit:board:join', (key: unknown, groupId: unknown) => joinGroup(db, sessionKey(key), id(groupId, 'group')), board)
  mutate('orbit:board:leave', (key: unknown) => leaveGroup(db, sessionKey(key)), board)
  mutate('orbit:board:rename', (groupId: unknown, label: unknown) => renameGroup(db, id(groupId, 'group'), checkGroupLabel(label)), board)
  mutate('orbit:board:ungroup', (groupId: unknown) => ungroup(db, id(groupId, 'group')), board)
  mutate(
    'orbit:board:pin',
    (key: unknown, pinned: unknown) => {
      if (typeof pinned !== 'boolean') throw new Error('Invalid pinned')
      setPinned(db, pinnableKey(key), pinned)
    },
    board,
  )
  mutate('orbit:board:movePin', (key: unknown, beforeKey: unknown) => movePin(db, pinnableKey(key), beforeKey === null ? null : pinnableKey(beforeKey)), board)
  // Marking a card done cleans up the git worktree its session ran in. The folder is looked up here from the row's kind
  // and id, never taken from the renderer. The row's list is told however it ends: a failed remote delete comes after
  // the local removal, and a reload after a kept or refused one costs nothing.
  /**
   * The folder a board row's session works in now, looked up from its kind and id; rejects an unknown row. A Claude
   * session's is read from its transcript now (readWorkFolder), for Chad's own click: the stored working folder can be
   * gone (no longer followed), missing (never read while background work could not) or stale (it moved meanwhile).
   * What the read finds is stored for the badge, both lists told when that changed; a folder it names that is gone (a
   * worktree since removed) means it works where it started again. A read that finds nothing, or fails (logged),
   * leaves the stored folder, else the one it started in.
   */
  const rowFolder = async (kind: unknown, rowId: unknown): Promise<string | null> => {
    if (kind !== 'outside' && kind !== 'run') throw new Error('Invalid row kind')
    const rid = id(rowId, 'session')
    const row = kind === 'run' ? getRun(db, rid) : getExternalSession(db, rid)
    if (!row) throw new Error('Unknown session')
    const { provider, nativeRef } = row
    const folder = row.folder || null
    if (!folder || !nativeRef || provider !== 'claude') return folder
    const stored = workFolderOf(db, provider, nativeRef, folder)
    try {
      const read = await readWorkFolder(nativeRef, folder, stored)
      if (read) {
        const now = isFolder(read) ? read : folder
        if (setWorkFolder(db, nativeRef, folder, now)) {
          const refs = refsOfSession(db, provider, nativeRef)
          if (refs.runs.length) broadcast({ kind: 'sessions', runIds: refs.runs })
          if (refs.outside.length) broadcast({ kind: 'outside', outsideIds: refs.outside })
        }
        return now
      }
    } catch (err) {
      console.warn(`[orbit] reading where session ${nativeRef} works failed: ${errorMessage(err)}`)
    }
    return stored
  }
  /**
   * The worktree a row's folder is in, read for Chad's own click: even where background work waits for a grant, and a
   * read that got in records one (a worktree named by its path's layout is not read here).
   */
  const rowWorktree = (folder: string) => {
    const found = worktreeOf(folder, 'user')
    if (found.reached) grantFolder(folder)
    return found
  }
  handle('orbit:board:worktreeOf', async (_e, kind: unknown, rowId: unknown): Promise<Worktree | null> => {
    const folder = await rowFolder(kind, rowId)
    const tree = folder ? rowWorktree(folder).tree : null
    return tree && { ...tree, path: homeRelative(tree.path, homedir()) }
  })
  handle('orbit:board:cleanUpWorktree', async (_e, kind: unknown, rowId: unknown, force: unknown): Promise<WorktreeCleanup> => {
    if (typeof force !== 'boolean') throw new Error('Invalid force')
    const folder = await rowFolder(kind, rowId)
    // The cleanup's own read records the grant when worktreeOf's did not (a worktree named by its path's layout).
    if (!folder) return { status: 'none' }
    const { tree, reached } = rowWorktree(folder)
    if (!tree) return { status: 'none' }
    // A shift item's worktree is its session's working folder while it works or is checked: checked here, right before
    // the removal, whatever the card or its confirm showed.
    if (await workspaceReserved(db, tree.path)) throw new Error(SHIFT_WORKTREE_IN_USE)
    // Cleanup affects every session under the removed tree, including paths reached through aliases.
    try {
      const cleanup = await cleanUpWithTerminals(tree.path, force, () => cleanUpWorktree(tree, force), terminals)
      if (!reached && cleanup.status !== 'none') grantFolder(folder)
      // Sessions that worked in it work where they started again: their badge and shell commands go back there together.
      if (cleanup.status === 'removed') {
        dropWorkFoldersIn(db, tree.path)
        forgetGitPointersIn(tree.path)
      }
      return cleanup
    } finally {
      broadcast(kind === 'run' ? { kind: 'outside', pairedWithSessions: true } : { kind: 'outside' })
      if (kind === 'run') broadcast({ kind: 'sessions' })
    }
  })
  /** Clear notices and close idle terminals only after the marks commit. Running jobs continue. */
  const onSessionsDone = (refs: SessionRef[]) => {
    const keys = new Set<string>()
    let changed = false
    for (const ref of refs) {
      try {
        const resolved = resolveSession(db, ref)
        keys.add(terminalKey('run' in resolved ? resolved.run.id : null, ref))
        if (removeNotices('run' in resolved ? resolved.run : resolved.outside)) changed = true
      } catch {
        // A session gone meanwhile has no terminals of its own to close.
      }
    }
    if (keys.size) void terminals?.closeIdle(keys)
    if (changed) broadcast({ kind: 'notifications' })
  }
  // Desktop and phone marks share a transaction, linked checks, named updates and idle terminal cleanup.
  const saveSessionDone = (refs: SessionRef[], done: boolean) => {
    const checks = transaction(db, () => {
      let count = 0
      for (const ref of refs) {
        const closed = setSessionDone(db, ref, done)
        if (closed === null) throw new Error('A session is no longer on the board. Try again.')
        count += closed
      }
      return count
    })
    if (checks) notifyTodos()
    const outsideIds = refs.filter(r => r.type === 'outside').map(r => r.id)
    const runIds = refs.filter(r => r.type === 'run').map(r => r.id)
    if (outsideIds.length) broadcast({ kind: 'outside', outsideIds })
    if (runIds.length) broadcast({ kind: 'sessions', runIds })
    if (done) onSessionsDone(refs)
  }
  handle('orbit:board:markDone', (_e, input: unknown) => {
    if (!Array.isArray(input) || !input.length) throw new Error('Invalid sessions')
    saveSessionDone(input.map(parseSessionRef), true)
  })
  // Board sessions: runs and the thread view. Starting and replying go through the supervisor, which
  // broadcasts the run's changes itself; a reply that files an outside session also tells the outside list.
  const sessions: SessionsDeps = {
    db,
    supervisor,
    sources: outside.sources,
    contextualReplies: jobs.replies,
    home: homedir(),
    folderChecks,
    grantFolder,
    threadChanged: (key, filed) => broadcast({ kind: 'thread', key, ...filed }),
    ...(held ? { held } : {}),
    ...(providerShown ? { providerShown } : {}),
    routerAvailable,
    ...(approvals ? { approvals } : {}),
    ...(shells ? { shells } : {}),
    waitingFor: (runId) => supervisor.heldFor(runId),
    // A session with the dot goes into its room while it is ready.
    dot: () => {
      const status = dot?.status()
      return status?.state === 'ready' && status.roomId ? { roomId: status.roomId, name: status.name ?? 'dot' } : null
    },
    // The dot's first run is pinned as it starts: an open board reads its layout again.
    boardChanged: () => broadcast({ kind: 'board' }),
    ...outside.replies,
  }
  const portable = new PortableAgents(orbitHome)
  const managed = new ManagedRuns(
    portable,
    { ...sessions, providerShown: (provider) => isCliProvider(provider) && !!agents.current?.() && providerShown?.(provider) === true },
    broadcast,
    quitting,
    Date.now,
    slackScreen(jobs),
  )
  const composerChanged = (runId: string) => {
    broadcast({ kind: 'managed-request', runId })
    broadcast({ kind: 'sessions', runIds: [runId] })
    sessionTools?.waits.changed(runId)
  }
  const managedConversation = new ManagedAgentConversation(db, portable, managed, sessions.home, composerChanged)
  // A side session start an agent proposed tells the windows and waits as a managed request does.
  onComposerRequests(db, composerChanged)
  handle('orbit:runs:proposals', (_e, runId: unknown) => startProposals(db, id(runId, 'run')))
  handle('orbit:runs:answerProposal', (_e, runId: unknown, proposal: unknown, accept: unknown) => {
    if (typeof accept !== 'boolean') throw new Error('Choose whether to start this side session.')
    return answerStartProposal(db, id(runId, 'run'), id(proposal, 'proposal'), accept)
  })
  handle('orbit:managed:conversation', (_e, runId: string, requestOnly?: boolean) => managedConversation.conversation(runId, requestOnly))
  handle('orbit:managed:answer', (_e, runId: string, requestId: string, accept: unknown) => {
    if (typeof accept !== 'boolean') throw new Error('Choose whether to apply this request.')
    return managedConversation.answer(runId, requestId, accept)
  })
  handle('orbit:managed:state', (_e, ref: Revision, runId?: string) =>
    runId === undefined ? managed.state(ref) : managedConversation.conversationState(runId, ref))
  handle('orbit:managed:folder', (e) => chooseFolder(e, { title: 'Choose a project folder', properties: ['openDirectory'] }))
  handle('orbit:managed:reviewFolder', (_e, folder: unknown) => {
    if (typeof folder !== 'string' || !isAbsolute(folder) || folder.includes('\0'))
      throw new Error('Choose an accessible project folder.')
    return projectFolder(folder)
  })
  handle('orbit:managed:configure', (_e, ref: Revision, token: unknown, config: unknown, project: unknown) => {
    if (project === undefined) return managed.configure(ref, token, config)
    if (!isRecord(project) || typeof project.folder !== 'string' || !isAbsolute(project.folder) ||
        typeof project.folderId !== 'string' || !project.folderId)
      throw new Error('Review the project folder again.')
    return managed.configure(ref, token, config, { folder: project.folder, folderId: project.folderId })
  })
  handle('orbit:managed:schedule', (_e, ref: Revision, token: unknown, enabled: unknown) => managed.schedule(ref, token, enabled))
  handle('orbit:managed:run', (_e, ref: Revision, token: unknown) => managed.runNow(ref, token))
  handle('orbit:managed:reset', (_e, ref: Revision, token: unknown) => managed.resetSession(ref, token))
  const saveAgent = (raw: unknown, previous?: Revision, imported = false, sourceRunId?: string) => {
    const draft = portable.save(raw, previous, imported, sourceRunId)
    if (previous) managed.draftSaved(draft.id)
    broadcast({ kind: 'portable' })
    return draft
  }
  const withModel = <T>(
    task: 'draft_reviewer' | 'test_reviewer',
    model: unknown,
    fn: (hk: import('./housekeeping').Housekeeper) => Promise<T>,
  ) =>
    jobs.limited(async () => {
      const hk = jobs.housekeeper()
      if (!hk || !model || hk.modelFor?.(task) !== model) throw new Error('Preview model changed or unavailable. Reopen Agents.')
      return fn(hk)
    })
  handle('orbit:portable:list', (_e, ids?: string[], mode?: 'status') => {
    if (ids !== undefined && !isStrings(ids)) throw new Error('Invalid agent IDs.')
    const list = ids ? { drafts: [...new Set(ids)].map(id => portable.get(id)), problems: [] } : portable.list()
    return { ...list, model: previewModel(jobs.housekeeper()), ...managed.listDetails(list.drafts, mode !== 'status') }
  })
  handle('orbit:portable:save', (_e, raw: unknown, previous?: Revision, imported?: unknown) => saveAgent(raw, previous, imported === true))
  handle('orbit:portable:history', (_e, id: string) => portable.history(id))
  handle('orbit:portable:archive', (_e, previous: Revision) => managedConversation.archive(previous))
  handle('orbit:portable:generate', (_e, request: unknown, model: unknown) =>
    withModel('draft_reviewer', model, (hk) => generateReviewer(hk, request)),
  )
  handle('orbit:portable:preview', (_e, raw: unknown, model: unknown) =>
    withModel('test_reviewer', model, (hk) => testReviewer(hk, raw)),
  )
  handle('orbit:portable:open', (_e, host: unknown) => {
    if (host !== 'chatgpt' && host !== 'claude') throw new Error('Unknown host.')
    return shell.openExternal(host === 'chatgpt' ? 'https://chatgpt.com/' : 'https://claude.ai/code/routines')
  })
  const filters = [{ name: 'Orbit agent', extensions: ['json'] }]
  handle('orbit:portable:export', async (_e, raw: unknown) => {
    const definition = parsePortableDefinition(raw)
    const choice = await dialog.showSaveDialog({ title: 'Export agent definition', defaultPath: 'agent.json', filters })
    if (choice.canceled || !choice.filePath) return false
    await writeFileAtomic(choice.filePath, JSON.stringify(definition, null, 2) + '\n', 0o600)
    return true
  })
  handle('orbit:portable:import', async () => {
    const choice = await dialog.showOpenDialog({ title: 'Import agent definition', properties: ['openFile'], filters })
    return choice.canceled || !choice.filePaths[0] ? null : parsePortableDefinition(readAgentJson(choice.filePaths[0]))
  })
  held?.bind(sessions, ready)
  // A session's call waits for the launch's start like every IPC call that acts (a run kept across a restart can call
  // before its runs are reconciled). The tools make a start or send one action for skill discovery themselves, so a
  // wait after it is not part of it.
  if (sessionTools) {
    const tools = sessionToolHandlers(sessions, outside.readUsage, sessionTools.waits, showNotice, sessionTools.reminders)
    const update = sessionTools.updates && orbitUpdateHandler(db, sessionTools.updates)
    const approveProject = projectApproval(db, (id) => supervisor.agentLive(id), async (detail, signal) => {
      // macOS needs a parent for AbortSignal to dismiss a pending sheet.
      const win = BrowserWindow.getAllWindows().find(w => w.isVisible() && !w.isMinimized() && isOrbitPage(w.webContents.getURL()))
      if (!win) throw new Error('Open Orbit to review project tracker permissions.')
      const { response } = await dialog.showMessageBox(win, {
        type: 'question', message: 'Remember these tracker permissions for this project?', detail,
        buttons: ['Allow for Project', 'Cancel'], defaultId: 1, cancelId: 1, signal,
      })
      return response === 0
    })
    sessionTools.server.bind({
      capabilities: (runId, args, exposed, signal) => ready.then(() => args.service !== undefined
        ? discoverConnectors(db, runId, args, (id, provider) => supervisor.connectorSnapshot(id, provider, signal), signal)
        : sessionCapabilities(db, runId, args, exposed, {
            linear: sessionTools.linear, updater: sessionTools.updater, commands, sites,
          })),
      start: (...args) => ready.then(() => tools.start(...args)),
      send: (runId, args, signal) => ready.then(() => tools.send(runId, args, signal)),
      wait: (runId, args, signal) => ready.then(() => tools.wait(runId, args, signal)),
      read: (runId, args) => ready.then(() => tools.read(runId, args)),
      list: (runId) => ready.then(() => tools.list(runId)),
      cost: (runId) => ready.then(() => tools.cost(runId)),
      projectApproval: (runId, args, signal) => ready.then(() => approveProject(runId, args, signal)),
      trackerPolicy: (runId) => runTrackerGuidance(db, runId),
      reportingBlock: runId => reportingBlock(db, runTrackerPolicy(db, runId)),
      trackerWrite: (runId, action, args, signal) => ready.then(() => tracker.write(runId, action, args, signal)),
      draft: (runId, args, kind) =>
        ready.then(() => {
          if (!getRun(db, runId)) throw new Error('Unknown session.')
          const draft = kind === 'plan'
            ? saveAgent({ ...args, schemaVersion: 2 }, undefined, false, runId)
            : saveAgent(reviewer(args))
          const saved = 'Saved local draft “' + draft.definition.name + '” in Agents → ' + MANAGED_AGENTS_LABEL +
            '. No deployment or subscription was created.'
          return kind === 'plan'
            ? saved + ' Draft ID ' + draft.id + ', revision ' + draft.revision +
              '. Open Orbit Managed beside the composer to review its instructions and set up a run or schedule.'
            : saved
        }),
      managed: (runId, tool, args, signal) => ready.then(() => managedConversation.call(runId, tool, args, signal)),
      reminder: tools.reminder && ((runId, args) => ready.then(() => tools.reminder!(runId, args))),
      notify: (runId, args) => ready.then(() => tools.notify(runId, args)),
      update: update && ((runId, tool, args, signal) => ready.then(() => update(runId, tool, args, signal))),
      // Judged once the launch has taken back the runs it can (reconcileAfterRestart), so a reattached run's calls work.
      live: (runId) => ready.then(() => supervisor.agentLive(runId)),
    })
  }
  early('orbit:sessions:list', (_e, ids?: unknown) => boardRows(db, outside.sources, {
    ...rowOptions(), only: 'runs', runIds: ids === undefined ? undefined : parseIds(ids, 'run ids'),
  }), outsideChanged)
  handle('orbit:sessions:start', (event, input: unknown) => oneDiscoveryPerAction(async () => {
    if (!isRecord(input) || !Object.hasOwn(input, 'pluginDraftId')) return startSession(sessions, input, typed)
    if (input.parent || input.agentInterview || input.command || input.provider === 'dot' ||
        typeof input.text !== 'string' || !input.text.trim()) throw new Error('Enter instructions for a new local session.')
    const draft = await redeemDraft(event.sender, input.pluginDraftId)
    const guard = Object.assign(draft.check, { requiresFreshInputs: true })
    return startSession(sessions, input, undefined, draft.record, undefined, guard, draft.context)
  }))
  // Only a load the renderer says Chad opened himself may start a guarded folder's check (threadAccess).
  handle('orbit:sessions:thread', (event, raw: unknown, opts: unknown, base: unknown) => {
    const ref = parseSessionRef(raw)
    const opened = (opts as { opened?: unknown } | null)?.opened === true
    const load = () => sessionThread(sessions, ref, { opened })
    if (base === undefined) return load()
    let reader = threadUpdates.get(event.sender)
    if (!reader) {
      reader = new ThreadUpdates()
      threadUpdates.set(event.sender, reader)
    }
    return reader.read(ref, typeof base === 'number' ? base : null, load)
  })
  handle('orbit:sessions:subagents', (_e, ref: unknown) => sessionSubagents(sessions, parseSessionRef(ref)))
  handle('orbit:sessions:subagentPage', (_e, ref: unknown, id: unknown, cursor: unknown) => {
    if (typeof id !== 'string' || (cursor !== null && typeof cursor !== 'string')) throw new Error('Invalid subagent page request')
    return sessionSubagentPage(sessions, parseSessionRef(ref), id, cursor)
  })
  handle('orbit:sessions:childDefaults', (_e, ref: unknown) => childDefaults(sessions, parseSessionRef(ref)))
  handle('orbit:sessions:setExtraFolders', (_e, ref: unknown, folders: unknown) => setSessionExtraFolders(sessions, parseSessionRef(ref), folders))
  // Which of a composer's extra folders are gone, so it marks their chips (a refused send names only the first).
  handle('orbit:sessions:goneFolders', (_e, folders: unknown) => goneFolders(folders))
  handle('orbit:sessions:watch', (_e, ref: unknown) => watches?.watch(parseSessionRef(ref)))
  handle('orbit:sessions:unwatch', (event, raw: unknown) => {
    const ref = parseSessionRef(raw)
    threadUpdates.get(event.sender)?.clear(ref)
    watches?.unwatch(ref)
  })
  // Refusals that need nothing saved come first; a reply refused before anything recorded it removes its images.
  // A reply carries the shell commands Chad ran since his last one (ShellRuns.carry); replyToSession puts them ahead of
  // his words. A slash command carries none: they wait for the next message that is not one.
  handle('orbit:sessions:reply', (_e, ref: unknown, text: unknown, images: unknown, command: unknown, liveCodex: unknown) => oneDiscoveryPerAction(async () => {
    const from = parseSessionRef(ref)
    try {
      refuseReplyEarly(sessions, from)
      const picked = pickedCommand(command)
      const message = await acceptMessage(text, images)
      const resolved = from.type === 'outside' ? null : resolveSession(db, from)
      if (await answeredTyped(resolved && 'run' in resolved && !isObserved(resolved.run) ? resolved.run.id : undefined, message, picked)) return from
      const recorded = (err: unknown) => err instanceof RecordedReplyError
      return await sendOrDiscard(
        message,
        async () => {
          const reply = await typed({ session: from }, message, picked)
          const send = (carried: ShellRun[]) => replyToSession(sessions, from, { ...reply, shells: carried }, liveCodex === true)
          return await (shells && !reply.command ? shells.carry(shellKey(sessions, from), send, recorded) : send([]))
        },
        recorded,
      )
    } finally {
      if (from.type === 'outside') {
        // A reply may have filed the session even on failure, moving its children between parents.
        broadcast({ kind: 'outside', pairedWithSessions: true })
        broadcast({ kind: 'sessions' })
      } else broadcast({ kind: 'sessions', runIds: [from.id] })
    }
  }))
  // The `/` menu's commands for a run, a session, or a new session's provider and folder.
  handle('orbit:commands:list', (_e, target: unknown, refreshPlugins: unknown) => {
    const parsed = parseCommandTarget(target)
    if (!commands) throw new Error('Slash commands are not available')
    return oneDiscoveryPerAction(() => commands.list(parsed, refreshPlugins === true))
  })
  // The `@` menu's files, from the folder the same targets work in and its extra folders: a run's saved ones, or the
  // ones a new session's composer holds (`extraFolders`, absolute). A new Scratch session's folder is made only when it
  // starts, so it has no files yet (the scratch root holds other sessions' folders), only its extras'; an outside
  // session whose folder is not known has none to list.
  handle('orbit:files:list', async (_e, target: unknown, extraFolders: unknown) => {
    const parsed = parseCommandTarget(target)
    if ('folder' in parsed) {
      const extras = extraFolders ?? []
      if (!isStrings(extras) || !extras.every((f) => isAbsolute(f))) throw new Error('Invalid command target')
      const main = parsed.folder === SCRATCH ? null : parsed.folder
      // Not validated yet (Start checks them): what Start would refuse is never listed (listableExtraFolders).
      return listSessionFiles(main, await listableExtraFolders(main, extras))
    }
    const { folder, runId } = await resolveCommandTarget(db, parsed)
    const extras = runId ? (getRun(db, runId)?.extraFolders ?? []) : []
    return folder ? listSessionFiles(folder, extras) : { files: [], truncated: false }
  })
  handle('orbit:sessions:activity', () => {
    const entries = [...(shells?.activity() ?? []), ...(terminals?.activity?.() ?? [])]
    return entries.map(([key, signals]) => {
      const ref = sessionFromKey(key)
      const runId = ref?.type === 'outside' ? getExternalSession(db, ref.id)?.runId : null
      return [runId ? threadKey({ type: 'run', id: runId }) : key, signals]
    })
  })
  const previews = (ref: SessionRef) => {
    const resolved = resolveSession(db, ref)
    const run = 'run' in resolved ? resolved.run : null
    const ptyKey = terminalKey(run?.id ?? null, ref)
    const commandsKey = shellKey(sessions, ref)
    return discover(() => {
      const agent = run && supervisor.previewPid(run)
      return [...(shells?.roots(commandsKey) ?? []), ...(terminals?.roots?.(ptyKey) ?? []), ...(agent ? [agent] : [])]
    })
  }
  handle('orbit:sessions:previews', (_e, ref: unknown) => previews(parseSessionRef(ref)))
  handle('orbit:sessions:openPreview', async (_e, ref: unknown, requested: unknown, https: unknown) => {
    const available = await previews(parseSessionRef(ref))
    const match = isRecord(requested) && available.find((p) => p.address === requested['address'] && p.pid === requested['pid'])
    if (!match) throw new Error('That preview is no longer running in this session.')
    await shell.openExternal((https === true ? 'https://' : 'http://') + match.address + '/')
  })
  handle('orbit:sessions:dismissCheck', (_e, ref: unknown, id: unknown) => {
    if (typeof id === 'string') shells?.dismiss(shellKey(sessions, parseSessionRef(ref)), id)
  })
  handle('orbit:sessions:shell', (_e, ref: unknown, command: unknown, watched: unknown) => {
    if (quitting()) throw new Error(QUITTING)
    if (!shells) throw new Error('Shell commands are not available')
    if (typeof command !== 'string' || !command.trim()) throw new Error(EMPTY_COMMAND)
    const from = parseSessionRef(ref)
    shells.start(shellKey(sessions, from), sessionFolder(sessions, from), command.trim(), watched === true)
  })
  // Send again on a failed held reply, from the session's thread view (the reply waits for its session's outside row).
  handle('orbit:sessions:retryHeld', (_e, ref: unknown) => {
    const resolved = resolveSession(db, parseSessionRef(ref))
    const own = ownOutsideSession(db, resolved)
    if (own) held?.retry(own.id)
  })
  handle('orbit:sessions:dismissHeld', (_e, ref: unknown, row: unknown) => {
    const own = ownOutsideSession(db, resolveSession(db, parseSessionRef(ref)))
    if (own && typeof row === 'number') held?.dismiss(own.id, row)
  })
  // A `!` typed in a composer: the terminal's environment is read now, so the command does not wait on the shell profile.
  // A failure is reported by the command that needs it.
  handle('orbit:sessions:warmShell', () => {
    void warmTerminalEnv().catch(() => {})
  })
  handle('orbit:sessions:stopShell', (_e, ref: unknown, runId: unknown) => {
    if (runId !== undefined && typeof runId !== 'string') throw new Error('Invalid command')
    shells?.stop(shellKey(sessions, parseSessionRef(ref)), runId)
  })
  // A rename is keyed by the provider session (an outside row's, or its run's once the run has started one), stored and
  // shown at once, then pushed to the session's app, which tells the views of each state it records. A name the
  // session already has changes and pushes nothing.
  handle('orbit:sessions:rename', async (_e, ref: unknown, title: unknown): Promise<RenameReach> => {
    const resolved = resolveSession(db, parseSessionRef(ref))
    const { provider, nativeRef } = 'run' in resolved ? resolved.run : resolved.outside
    if (!nativeRef) throw new Error('This session has not started yet, so it has no name to change')
    if (!renameInOrbit(db, provider, nativeRef, title)) return { orbitOnly: false }
    tellTitleChanges(db, [{ provider, nativeRef }], broadcast)
    return pushRename(provider, nativeRef)
  })
  handle('orbit:sessions:setDone', (_e, runId: unknown, done: unknown) => {
    if (typeof done !== 'boolean') throw new Error('Invalid done')
    const ref = { type: 'run' as const, id: id(runId, 'run') }
    if (!getRun(db, ref.id)) throw new Error('Unknown run')
    saveSessionDone([ref], done)
  })
  handle('orbit:sessions:folders', () => recentFolders(db, 'background'))
  handle('orbit:sessions:checkFolder', (_e, folder: unknown, text: unknown) => {
    if (typeof folder !== 'string' || typeof text !== 'string') throw new Error('Invalid folder check')
    return checkFolder(db, folder, text)
  })
  handle('orbit:sessions:chooseFolder', (e) => chooseFolder(e, { properties: ['openDirectory', 'createDirectory'] }))
  // Follow-ups: every change here is Chad's (Tasks' own changes come from its session in main). A change tells the
  // tab to refresh once it is done; one that changed nothing (a no-op edit, closing a closed todo) tells nothing.
  const todoMutate = <A extends unknown[], R>(channel: string, fn: (...args: A) => R) =>
    handle(channel, async (_e, ...args) => {
      const result = await fn(...(args as unknown as A))
      if (result !== false) notifyTodos()
      return result
    })
  early('orbit:todos:list', () => listTodos(db, Date.now(), outside.sources), outsideChanged)
  todoMutate('orbit:todos:create', (input: unknown) =>
    createTodo(db, { ...parseNewTodo(input), by: 'chad', origin: 'manual' }, outside.sources),
  )
  todoMutate('orbit:todos:update', (todoId: unknown, patch: unknown) => {
    const todo = id(todoId, 'todo')
    const changed = updateTodo(db, todo, parseTodoPatch(patch), 'chad')
    // Moved to Checks for a session already marked done: it closes after the edit, as the done mark's close (a change
    // the windows hear of even when the edit itself changed nothing).
    return closeChecksOfDoneSessions(db, [todo]) > 0 || changed
  })
  todoMutate('orbit:todos:close', (todoId: unknown, kind: unknown) => {
    if (kind !== undefined && kind !== 'closed' && kind !== 'dismissed') throw new Error('Invalid close kind')
    return closeTodo(db, id(todoId, 'todo'), 'chad', kind ?? 'closed')
  })
  todoMutate('orbit:todos:reopen', (todoId: unknown) => reopenTodo(db, id(todoId, 'todo'), 'chad'))
  todoMutate('orbit:todos:undo', (eventId: unknown) => undoEvent(db, id(eventId, 'event')))
  todoMutate('orbit:todos:remove', (todoId: unknown) => deleteTodo(db, id(todoId, 'todo')))
  // Accepting applies Tasks' proposed change (or marks it stale when it no longer applies); dismissing drops it.
  todoMutate('orbit:todos:suggestions:accept', (suggestionId: unknown) => {
    const changed = acceptSuggestion(db, id(suggestionId, 'suggestion'))
    // A check it adds, or makes, for a session already marked done closes after it, as the done mark's close (a change
    // the windows hear of even when the accept itself changed nothing).
    return closeChecksOfDoneSessions(db) > 0 || changed
  })
  todoMutate('orbit:todos:suggestions:dismiss', (suggestionId: unknown) => dismissSuggestion(db, id(suggestionId, 'suggestion')))
  // Task groups. Every change is Chad's and tells the tab, as a todo change does; a send also tells the board (its Home
  // group) and the sessions (the runs it started).
  // Group similar and the screen run on housekeeping (none once Orbit is quitting), in its shared model-call slots.
  const taskDeps: TaskGroupsDeps = {
    db,
    housekeeper: () => jobs.housekeeper(),
    limit: (fn) => jobs.limited(fn),
    sessions,
    // A screen's verdicts show on the tasks themselves: the tab reads the list again as each call's verdicts land.
    screened: notifyTodos,
    log: (m) => console.error(m),
  }
  early('orbit:tasks:groups', () => ({ groups: listTaskGroups(db), passRate: passRate(db, Date.now()) }))
  todoMutate('orbit:tasks:createGroup', (name: unknown, todoIds: unknown) =>
    createTaskGroup(db, { name: checkGroupLabel(name), by: 'chad', todoIds: todoIds === undefined ? [] : parseIds(todoIds, 'tasks') }),
  )
  handle('orbit:tasks:renameGroup', (_e, groupId: unknown, name: unknown) => {
    const taskGroupId = id(groupId, 'task group')
    renameTaskGroup(db, taskGroupId, checkGroupLabel(name))
    notifyTodos()
    // Its live Home group took the name too.
    if (getTaskGroup(db, taskGroupId).boardGroupId) broadcast(board)
  })
  todoMutate('orbit:tasks:setGroupFolder', (groupId: unknown, folder: unknown) => {
    setTaskGroupFolder(db, id(groupId, 'task group'), parseFolder(folder))
  })
  // A group's own extra folders, validated like a session's (no main folder: each task's is checked when it is sent).
  // The folders it keeps of the list it shows (its own, else the Tasks defaults) are not read again: taking one out
  // never fails on another that is gone.
  todoMutate('orbit:tasks:setGroupExtraFolders', async (groupId: unknown, folders: unknown) => {
    const taskGroupId = id(groupId, 'task group')
    const shown = getTaskGroup(db, taskGroupId)
    const kept = await validateExtraFolders(null, folders, shown.extraFoldersError ? {} : { saved: shown.extraFolders })
    setTaskGroupExtraFolders(db, taskGroupId, kept)
    return kept
  })
  todoMutate('orbit:tasks:dissolveGroup', (groupId: unknown) => dissolveTaskGroup(db, id(groupId, 'task group'), 'chad'))
  todoMutate('orbit:tasks:move', (todoId: unknown, groupId: unknown) =>
    moveTodo(db, id(todoId, 'todo'), groupId === null ? null : id(groupId, 'task group'), 'chad'),
  )
  todoMutate('orbit:tasks:undoBatch', (batchId: unknown) => undoBatch(db, id(batchId, 'batch')))
  // Group similar tells the tab only when it placed something (a batch to undo).
  handle('orbit:tasks:groupSimilar', async (_e, kind: unknown) => {
    const result = await groupSimilar(taskDeps, checkKind(kind))
    if (result.batchId !== null) notifyTodos()
    return result
  })
  // Tells the tab as each call's verdicts are stored (taskDeps.screened), not once at the end.
  handle('orbit:tasks:screen', (_e, groupId: unknown) => screenGroup(taskDeps, id(groupId, 'task group')))
  handle('orbit:tasks:sendPreview', (_e, groupId: unknown) => sendPreview(taskDeps, id(groupId, 'task group')))
  // One user action, however many sessions it starts: they share one read of the skills.
  handle('orbit:tasks:send', async (_e, req: unknown) => {
    const result = await oneDiscoveryPerAction(() => sendGroup(taskDeps, parseSendRequest(req)))
    notifyTodos()
    if (result.started.length) {
      broadcast(board)
      broadcast({ kind: 'sessions', runIds: result.started.map(s => s.runId) })
    }
    return result
  })
  // Like orbit:outside:open, the link is built in main from the stored ids; unlike it, nothing is marked seen.
  handle('orbit:todos:openSource', async (_e, todoId: unknown) => {
    const source = todoSource(db, id(todoId, 'todo'))
    const url = source && openWays(outside.sources, source).url
    if (!url) throw new Error('This session has no app to open it in.')
    await shell.openExternal(url)
  })
  // The Tasks session: Chad's message goes out as its own batch; the runner tells the list and the status itself.
  // Before the runner starts (or with the watcher off) there is nothing to tell, and nothing is paused.
  handle('orbit:foryou:tell', async (_e, text: unknown, images: unknown) => {
    if (typeof text !== 'string' || (!text.trim() && !(Array.isArray(images) && images.length > 0))) throw new Error('Invalid message')
    if (text.length > MAX_TELL) throw new Error(`A message to Tasks is at most ${MAX_TELL} characters`)
    const runner = forYou()
    if (!runner) throw new Error('Tasks is not running')
    const message = await acceptMessage(text, images)
    return sendOrDiscard(message, () => runner.tell(message.text.trim(), message.images), isRecorded)
  })
  // The extra folders every Tasks send starts with: validated like a session's, with no main folder, and stored as JSON.
  // A change tells the tab too: a task group with no list of its own sends with these (listTaskGroups).
  handle('orbit:foryou:extraFolders', (): string[] => taskExtraFolderDefaults(db))
  handle('orbit:foryou:setExtraFolders', async (_e, folders: unknown) => {
    // The saved ones it keeps are not read again (a damaged list keeps none: every folder is checked).
    const saved = (() => {
      try {
        return taskExtraFolderDefaults(db)
      } catch {
        return []
      }
    })()
    const kept = await validateExtraFolders(null, folders, { saved })
    setSetting(db, TASKS_EXTRA_FOLDERS_KEY, folderListJson(kept))
    broadcast({ kind: 'settings', key: TASKS_EXTRA_FOLDERS_KEY })
    notifyTodos()
    return kept
  })
  handle('orbit:foryou:status', () => forYou()?.status() ?? { paused: null })
  handle('orbit:foryou:resume', () => {
    forYou()?.resume()
  })
  // The Agents tab. A list answers from the hub's last reads (a source never read is read first), so it waits for the
  // launch like any call that reads a provider's record. A refresh fetches the cloud sources again when due (or `force`,
  // the Refresh button); the hub tells every window when that changed the list. Open takes the link from the agent's
  // reader, built from what its store holds now, never from the renderer, and opens only an app's or a web page's link.
  handle('orbit:standing:list', () => standing()?.list() ?? { agents: [], problems: [] })
  handle('orbit:standing:held', () => standing()?.held() ?? { agents: [], problems: [] })
  handle('orbit:standing:refresh', async (_e, force: unknown) => {
    if (force !== undefined && typeof force !== 'boolean') throw new Error('Invalid force')
    await standing()?.refresh(force)
  })
  handle('orbit:standing:open', async (_e, key: unknown, runId: unknown) => {
    const hub = standing()
    await shell.openExternal(openableLink(await (hub ? hub.link(key, runId) : standingLink([], key, runId))))
  })
  handle('orbit:sites:list', () => sites()?.list() ?? { sites: [], problems: [], collections: [], collectionProblems: [] })
  handle('orbit:sites:refresh', async (_e, force: unknown) => {
    if (force !== undefined && typeof force !== 'boolean') throw new Error('Invalid force')
    await sites()?.refresh(force)
  })
  // The address comes from what main read for the key, never from the renderer, and opens only as an https page.
  handle('orbit:sites:open', async (_e, key: unknown) => {
    const hub = sites()
    if (!hub) throw new Error('Sites are not read yet.')
    await openExternalUrl(await hub.link(key), (u) => shell.openExternal(u))
  })
  // A collection site's change goes through its collection's CLI; main checks every argument's type and size first.
  handle('orbit:sites:changeTitle', async (_e, collectionKey: unknown, siteId: unknown, title: unknown) => {
    const hub = sites()
    if (!hub) throw new Error('Sites are not read yet.')
    return hub.changeTitle(id(collectionKey, 'collection', 512), id(siteId, 'site id', 512), id(title, 'title', TITLE_EDIT_MAX))
  })
  handle('orbit:sites:changeAddress', async (_e, collectionKey: unknown, siteId: unknown, name: unknown, confirmed: unknown) => {
    const hub = sites()
    if (!hub) throw new Error('Sites are not read yet.')
    if (typeof confirmed !== 'boolean') throw new Error('Invalid confirm')
    return hub.changeAddress(id(collectionKey, 'collection', 512), id(siteId, 'site id', 512), id(name, 'address name', 512), confirmed)
  })
  // Chad's groups of sites: the database's alone, so they read early (changes wait for the launch, as board's do). Keys,
  // group ids and labels are checked here; the store checks the rest (at least two distinct sites, that a group is live and not full).
  const sitesChanged: ChangeEvent = { kind: 'siteGroups' }
  const siteKey = (v: unknown): string => {
    if (!isSiteKey(v)) throw new Error('Invalid site')
    return v
  }
  early('orbit:sites:layout', () => siteLayout(db))
  mutate(
    'orbit:sites:group',
    (keys: unknown, label: unknown) => {
      if (!Array.isArray(keys) || keys.length > SITE_GROUP_MAX) throw new Error('Invalid sites')
      return makeSiteGroup(db, keys.map(siteKey), checkGroupLabel(label))
    },
    sitesChanged,
  )
  mutate('orbit:sites:join', (key: unknown, groupId: unknown) => joinSiteGroup(db, siteKey(key), id(groupId, 'group', 512)), sitesChanged)
  mutate('orbit:sites:leave', (key: unknown) => leaveSiteGroup(db, siteKey(key)), sitesChanged)
  mutate('orbit:sites:renameGroup', (groupId: unknown, label: unknown) => renameSiteGroup(db, id(groupId, 'group', 512), checkGroupLabel(label)), sitesChanged)
  mutate('orbit:sites:ungroup', (groupId: unknown) => ungroupSites(db, id(groupId, 'group', 512)), sitesChanged)
  handle('orbit:search:cancel', ({ sender }) => paletteSearches.stop(sender))
  handle('orbit:search', ({ sender }, query: unknown, folder: unknown) => {
    paletteSearches.stop(sender)
    if (typeof query !== 'string') throw new Error('Invalid query')
    const text = query.trim().slice(0, MAX_QUERY)
    const home = homedir()
    const partial = indexingMessages(db, text) ? { indexingMessages: true } : {}
    return paletteSearches.run(sender, async signal => {
      if (folder !== undefined) {
        const sessions = await searchPaletteSessions(db, home, text, searchFolderPath(folder, home), signal)
        return { sessions, tasks: [], sites: [], agents: [], ...partial }
      }
      const results = await searchEverything(text, {
        sessions: () => searchPaletteSessions(db, home, text, undefined, signal),
        todos: () => listTodos(db, Date.now(), outside.sources).todos,
        sites: () => sites()?.lastList(),
        standing: () => standing()?.list(),
      })
      return { ...results, ...partial }
    })
  })
  handle('orbit:openExternal', (_e, url: unknown) => openExternalUrl(url, (u) => shell.openExternal(u)))
  handle('orbit:isDismissedSessionLink', (_e, href: unknown) => isDismissedSessionLink(db, href))
  handle('orbit:openLink', (_e, href: unknown, folder: unknown) =>
    openLink(href, folder, {
      home: homedir(),
      realpath,
      stat,
      openPath: (p) => shell.openPath(p),
      reveal: (p) => shell.showItemInFolder(p),
      openWeb: (u) => openExternalUrl(u, (url) => shell.openExternal(url)),
      openSession,
    }),
  )
  handle('orbit:revealLink', (_e, href: unknown, folder: unknown) =>
    revealLink(href, folder, { home: homedir(), realpath, stat, reveal: (p) => shell.showItemInFolder(p) }),
  )
  // No argument: the one System Settings page a folder notice opens.
  handle('orbit:openPrivacySettings', () => openPrivacySettings((u) => shell.openExternal(u)))
  handle('orbit:claude:version', async () => {
    const version = await supervisor.cliVersion('claude')
    onClaudeVersion?.(version)
    return version
  })
  return { managed, saveSessionDone }
}

/**
 * What the per-provider reads (usage, models) do when a setting changes: showing a provider reads it now, and hiding one
 * drops its usage at once (its models stay known; the window leaves a hidden provider out itself).
 */
export const visibilityOnSetting =
  (...services: { visibilityChanged(): Promise<unknown> }[]) =>
  (key: string): void => {
    if (key === HIDDEN_KEY) for (const service of services) void service.visibilityChanged()
  }

/**
 * The models every provider's CLI last listed, hidden ones and those of a launch that reads nothing included (never waits
 * on a CLI; main reads them again itself, Check again included).
 */
export function registerModelsIpc(models: Pick<ModelService, 'snapshot'>): void {
  trustedHandle('orbit:models:get', () => models.snapshot())
}

/**
 * Usage and hours: the last usage snapshot (never waits on a CLI; main refreshes it itself) and this week's hours (a
 * short incremental scan of outside sessions, then the sums), which waits for `ready` (the launch's start, as
 * registerIpc's calls do).
 */
export function registerUsageIpc(usage: Pick<UsageService, 'snapshot'>, hours: Pick<Hours, 'get'>, ready: Promise<unknown> = Promise.resolve()): void {
  trustedHandle('orbit:usage:get', () => usage.snapshot())
  // The scan reads session records, so like every registerIpc call it waits for the launch's start: the shell's
  // environment (PATH, CODEX_HOME, Claude's folders) is in before any record is looked for.
  trustedHandle('orbit:hours:get', async () => {
    await ready
    return hours.get()
  })
}

/**
 * The packaged app's update: the running version, the update's state, a check Chad asks for, and the restart that
 * installs a downloaded update. `updater` resolves once the packaged app's updater has loaded. Without one (a launch
 * that is not the packaged app, or one whose updater failed to load) nothing is downloaded, and check and install
 * refuse. A change reaches the renderer as an 'update' event.
 */
export function registerUpdateIpc(version: string, updater: () => Promise<Pick<Updater, 'state' | 'checkNow' | 'install'> | null>): void {
  const loaded = async () => {
    const u = await updater()
    if (!u) throw new Error('Updates are off in this copy of Orbit')
    return u
  }
  trustedHandle('orbit:update:version', () => version)
  trustedHandle('orbit:update:state', async () => (await updater())?.state() ?? NO_UPDATE)
  trustedHandle('orbit:update:check', async () => (await loaded()).checkNow())
  trustedHandle('orbit:update:install', async () => (await loaded()).install())
}

/**
 * Orbit's notifications and the bundled release history (`releaseNotes`, read the first time it is asked for). Marking
 * them read is saved, and a change reaches the renderer as a 'notifications' event (the store's onChange).
 */
export function registerNotificationsIpc(notifications: Pick<Notifications, 'list' | 'markAllRead'>, releaseNotes: () => ReleaseNotes): void {
  trustedHandle('orbit:notifications:list', () => notifications.list())
  // Anything but a whole number marks no session's notification read, and anything but a version no update.
  trustedHandle('orbit:notifications:markAllRead', (_e, shown: unknown) => {
    const sessions = isRecord(shown) && Number.isSafeInteger(shown['sessions']) ? (shown['sessions'] as number) : null
    const update = isRecord(shown) && typeof shown['update'] === 'string' ? shown['update'] : null
    notifications.markAllRead({ sessions, update })
  })
  trustedHandle('orbit:releaseNotes:list', () => releaseNotes())
}
