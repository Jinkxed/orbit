import type { TrackerPolicy } from '../../shared/trackerPermissions'
import type { Subagent, SubagentPage } from '../../shared/subagents'
/**
 * Fixture data for UI development and screenshots: an in-memory OrbitBridge. Loaded only when window.orbit is
 * absent and ORBIT_FIXTURES=1; the app labels it "Fixture data" whenever it is in use.
 */
import { delegationRunKey } from '../../shared/delegation'
import { checkGroupLabel, childPinKey, fitGroupLabel, GROUP_KEYS_MAX, groupCardKey, isPinnableKey, isSessionCardKey, oneRowPerCard, parseCardKey, sessionCardKey, sessionRefKey } from '../../shared/board'
import { attachmentExtension, attachmentKind, attachmentsTitle, fileNames, isFile, withImages } from '../../shared/attachments'
import type { Attachment, StoredAttachment } from '../../shared/attachments'
import { choiceForModel, DEFAULT_MODEL, defaultEffort, DOT_MODEL, findModel, modelRoute, SPEED_WAITS } from '../../shared/models'
import type { DiscoveredModels, ModelInfo } from '../../shared/models'
import { markCurrent } from '../../shared/modelFamilies'
import { sessionContextOf } from '../../shared/orbitContext'
import { linkKind } from '../../shared/urls'
import { runLink, sessionLink } from '../../shared/orbitLinks'
import { activityAt, homeRelative as relativeTo, isObserved, LAST_TURN, OUTSIDE_PLACE, rowTitle, SESSION_HITS_MAX, sessionHit } from '../../shared/outside'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { openDeliveryIndex, resumeCommand, runDisplayTitle, runHeader, WAITING_FOR_YOU, WORKING } from '../../shared/runs'
import { ThreadUpdates } from '../../shared/threadUpdates'
import { addToolCall, checkSessionTitle, FORK_INTO_DOT, FORK_MID_TURN, FORK_UNREADABLE, holdReply, NOTICE_EVENT_TYPES, SCRATCH, sessionKey, withFiles, withNotices } from '../../shared/thread'
import type { TaskStep } from '../../shared/taskList'
import type { GitProgress } from '../../shared/git'
import type { LinearTicket, TicketStateType } from '../../shared/tickets'
import type { DraftList, PortableBridge } from '../../shared/portableAgents'
import type { ChildDefaults, HeldReply, SessionRef, SessionThread, Thread, ThreadItem } from '../../shared/thread'
import { isActive, openKinds, runWaitingReason } from '../../shared/status'
import { describePending } from '../../shared/pendingPrompt'
import { searchTerms } from '../../shared/text'
import { addDays, todayLocal } from '../../shared/dates'
import { type OrbitNotification, type Release, type ReleaseNotes, releaseTitle, keptNoticeNumber, updateNotification } from '../../shared/notifications'
import { hasTrigram, messageExcerpt, recordedMessageText, searchFolderPath, searchLists } from '../../shared/search'
import { FOR_YOU_MODE_KEY, FOR_YOU_PROVIDER_KEY } from '../../shared/foryou'
import { HOUSEKEEPING_KEY, HOUSEKEEPING_OFF, SUGGESTED_REPLIES_KEY, housekeepingSetting } from '../../shared/housekeeping'
import { DOT_ENABLED_KEY, dotDisplayName, type DotStatus } from '../../shared/dot'
import { keyFromPaste, NO_OPENROUTER, type OpenRouterStatus } from '../../shared/openrouter'
import {
  NIGHT_GROUP_ID,
  PHASE_WORDS,
  SETTLED_PHASES,
  SHIFT_TASK_CHARS,
  SHIFT_TASK_TOO_LONG,
  type NewShiftItem,
  type ShiftGroup,
  type ShiftGroupKind,
  type ShiftItem,
  type ShiftItemPatch,
  type ShiftLink,
  type ShiftRun,
  type ShiftRunItem,
  type ShiftsState,
  scheduleChanges,
} from '../../shared/shifts'
import {
  AGENT_PREFERRED_KEY,
  type DetectedAgents,
  everyAgent,
  HIDDEN_KEY,
  installedAgents,
  ONBOARDED_KEY,
  ONBOARDING_PENDING_KEY,
  parseHidden,
  setupState,
  wasOnboarded,
  withHidden,
} from '../../shared/agents'
import { APPEARANCE_KEY, SYSTEM_COLOR } from '../../shared/themes'
import type { AgentActionResult, AgentAuth, UpdatableProvider } from '../../shared/agents'
import { APPROVAL_HOOK_KEYS, approvalHookOn, type HookProvider } from '../../shared/approvalHook'
import { allowShown, type OutsideApproval } from '../../shared/outsideApproval'
import { offUnlessOn } from '../../shared/onOff'
import { REMOTE_CONTROL_KEYS, REMOTE_CONTROL_PROVIDERS } from '../../shared/remoteControl'
import type { RemoteControlDevices, RemoteControlProvider, RemoteControlStatus } from '../../shared/remoteControl'
import type { UsageSnapshot } from '../../shared/usage'
import { parseSchedule, SCHEDULE_KEY, type WeekHours } from '../../shared/schedule'
import type { StorageKind } from '../../shared/storage'
import { CLOSED_LIST_MS, checkDate, checkKind, checkText, foldText, GROUP_NEEDS_HOUSEKEEPING, isUnsent, NOT_SCREENED_OFF, stateForClose, undoKind, unsentInGroup } from '../../shared/todos'
import { trimmedText } from '../../shared/guards'
import { GROUP_SIMILAR_MAX, planGrouping, SCREEN_CHUNK } from '../../shared/taskGroups'
import { STANDING_REFRESH_AFTER_MS } from '../../shared/standing'
import type { AgentRun, StandingAgent, StandingList, StandingSourceId } from '../../shared/standing'
import { SITE_SOURCES, SITES_REFRESH_AFTER_MS } from '../../shared/sites'
import type { Site, SiteList, SiteSession, SiteSourceId } from '../../shared/sites'
import { isSiteKey, sitePinIndex, SITE_GROUP_MAX } from '../../shared/siteGroups'
import type { SiteGroup, SiteLayout } from '../../shared/siteGroups'
import type { CollectionSite, SiteCollection } from '../../shared/siteCollections'
import type {
  AgentChoice,
  BackgroundJob,
  BoardGroup,
  BoardLayout,
  ChangeEvent,
  CliProvider,
  ForYouOp,
  MobileStatus,
  NormalizedEvent,
  OrbitBridge,
  OutsideRow,
  PendingRequest,
  Provider,
  RenameReach,
  Run,
  SendPreviewRow,
  SendResult,
  StartProposal,
  TaskGroup,
  TaskPassRate,
  TaskScreen,
  TaskScreenResult,
  Todo,
  TodoActor,
  TodoEventKind,
  TodoSuggestion,
  UpdateState,
  Worktree,
  WorktreeCleanup,
} from '../../shared/types'
import { NO_UPDATE, shouldDownload } from '../../shared/updates'
import type { SessionCost } from '../../shared/cost'
import { fixtureTerminals } from './terminals.fixture'

/** Two background jobs as a working fixture session shows them: an agent mid-step and a shell. */
const FIXTURE_JOBS: BackgroundJob[] = [
  {
    id: 'a1f0c2',
    kind: 'agent',
    name: 'Build approval box',
    startedAt: new Date(Date.now() - 7 * 60_000).toISOString(),
    activity: { tool: { name: 'Edit', summary: 'src/renderer/thread/OutsideApprovalCard.tsx' }, text: null, at: new Date(Date.now() - 20_000).toISOString() },
  },
  { id: 'b9k2m1', kind: 'shell', name: 'codex review', startedAt: new Date(Date.now() - 3 * 60_000).toISOString(), activity: null },
]

/**
 * The subagents a fixture session started, by session id: o14 (a side session) runs FIXTURE_JOBS' agent, has three
 * finished (one stopped) and one in a workflow, so its view shows the subagents panel; o16 (a top session) has its gate
 * review workflow's agents.
 */
const FIXTURE_SUBAGENTS: Record<string, Subagent[]> = (() => {
  const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
  const agent = (id: string, name: string, status: Subagent['status'], started: number, last: number, extra: Partial<Subagent> = {}): Subagent => ({
    id, name, status, startedAt: at(started), lastActiveAt: at(last), step: null, workflowRunId: null, depth: 1, ...extra,
  })
  return {
    o14: [
      agent('a1f0c2', 'Build approval box', 'working', 7, 0.3, { step: FIXTURE_JOBS[0]!.activity && { tool: FIXTURE_JOBS[0]!.activity.tool, text: null } }),
      agent('wf_9e2a/a7d3e1', 'Review the approval hook', 'finished', 12, 9, { workflowRunId: 'wf_9e2a' }),
      agent('a5b8c0', 'Survey the hook settings', 'finished', 20, 16),
      agent('a3c9d4', 'Find the flaky integration test', 'finished', 34, 25),
      agent('a2e7f9', 'Try the slow migration path', 'stopped', 40, 38),
    ],
    o16: [
      agent('wf_7c1d/b1e4a0', 'Review the tab for correctness', 'working', 9, 0.5, { workflowRunId: 'wf_7c1d', step: { tool: { name: 'Read', summary: 'src/renderer/agents/Agents.tsx' }, text: null } }),
      agent('wf_7c1d/b2c7d3', 'Simplify the running list', 'finished', 9, 4, { workflowRunId: 'wf_7c1d' }),
    ],
  }
})()

/** A fixture subagent's conversation: the prompt it was given, a tool call and its answer (or its step while it works). */
function fixtureSubagentPage(sessionId: string, id: string): SubagentPage | null {
  const agent = FIXTURE_SUBAGENTS[sessionId]?.find((a) => a.id === id)
  if (!agent) return null
  const messages: ThreadItem[] = [
    { kind: 'user', id: `${id}:prompt`, text: `${agent.name}. Report what you find in a few lines.`, at: agent.startedAt },
    { kind: 'tools', id: `${id}:tools`, calls: [{ name: 'Read', summary: 'src/main/providers/claude/hooks.ts' }, { name: 'Grep', summary: 'approval' }] },
  ]
  if (agent.status === 'working') messages.push({ kind: 'tools', id: `${id}:now`, calls: [agent.step?.tool ?? { name: 'Edit', summary: '' }] })
  else messages.push({ kind: 'assistant', id: `${id}:answer`, text: agent.status === 'finished' ? 'Done. The hook settings live in one place, and nothing else writes them.' : 'Starting on the migration.', at: agent.lastActiveAt })
  return { messages, earlier: null }
}

export type FixtureBridge = OrbitBridge & {
  readonly fixture: true
  /** A new outside session appears, as a watcher scan would list it. */
  addOutside(row: OutsideRow): void
  /** The Tasks session pauses (with its reason) or resumes, as main's runner would after three failures or Retry. */
  setForYouPaused(reason: string | null): void
  /** The packaged app downloads an update, or drops one that failed (null), as main's updater would tell it. */
  setUpdate(version: string | null): void
  /** The newest published release a check finds from now on; null: none newer than the running version. */
  setNewestRelease(version: string | null): void
  /** The download under way fails, as main's updater would say why. */
  failDownload(message: string): void
  /** Main's usage service finishes a read with this snapshot, as a refresh or a Codex push would. */
  setUsage(snapshot: UsageSnapshot): void
  /** Main's model service finishes a read with these models, as a launch, interval or Check again read would. */
  setModels(models: DiscoveredModels): void
}

/**
 * A task group as a seed gives it: its open and sent counts are read from the todos, and `extraFolders` is its own list,
 * null when it has none saved (tasks.groups then lists the Tasks defaults, as main does).
 */
export type SeedTaskGroup = Omit<TaskGroup, 'openCount' | 'sentCount' | 'kind' | 'extraFolders' | 'extraFoldersError'> & { extraFolders: string[] | null }

/** The running Orbit's version in the fixture. */
export const FIXTURE_VERSION = '0.1.0'

/** An item as main's table holds it: what the page reads, and the thread it was added from (a run's id; null for none). */
export type FixtureShiftItem = ShiftItem & { sourceRunId: string | null }
/** A run as main's table holds it: what the page reads, its group's kind, when it finished (null while it runs), and each item's thread. */
export type FixtureShiftRun = Omit<ShiftRun, 'items'> & { kind: ShiftGroupKind; finishedAt: string | null; items: (ShiftRunItem & { sourceRunId: string | null })[] }

/** The shifts a fixture starts with, as main's tables hold them. */
export interface FixtureShifts {
  /** The custom groups, in the order made (Night shift is always there and is not listed). */
  groups: ShiftGroup[]
  /** Every waiting item, in order; groupId null for Queued, 'night' for Night shift. */
  items: FixtureShiftItem[]
  /** The runs, newest first. */
  runs: FixtureShiftRun[]
}

/** An item as main sends it, without what only its table keeps. */
const itemView = ({ sourceRunId: _, ...item }: FixtureShiftItem): ShiftItem => item
/** A run as main sends it, without what only its tables keep. */
const runView = ({ kind: _kind, finishedAt: _finished, items, ...run }: FixtureShiftRun): ShiftRun => ({ ...run, items: items.map(({ sourceRunId: _, ...item }) => item) })

export interface FixtureSeed {
  mobile?: MobileStatus['state']
  /** Side session starts waiting on the user's approval, by the run whose agent proposed them. */
  proposals?: Record<string, StartProposal[]>
  runs?: Run[]
  events?: RunEvent[]
  pending?: PendingRequest[]
  settings?: Record<string, string>
  /** Outside sessions awaiting filing. */
  outside?: OutsideRow[]
  /** Chad's groups and pins, as board.layout returns them. */
  board?: BoardLayout
  /** Follow-ups, as todos.list returns them; each one's lastEvent becomes an event undo can reverse. */
  todos?: Todo[]
  suggestions?: TodoSuggestion[]
  /** Live task groups, as tasks.groups lists them but for their counts (read from the todos); a seeded todo's groupId names one. */
  taskGroups?: SeedTaskGroup[]
  /** Why the Tasks session is paused; absent or null while it runs. */
  forYouPaused?: string | null
  /** Outside sessions' threads, by outside id; a session without one reads as unreadable. */
  threads?: Record<string, Thread>
  /** Housekeeping drafts keyed by sessionKey, with the last assistant item's id. */
  contextualReplies?: Record<string, NonNullable<SessionThread['contextualReply']>>
  /**
   * Orbit runs' threads read from elsewhere than their events, by run id: the ChatGPT dot's room as Orbit mirrors it. They
   * come before the run's events, as a fork's history does.
   */
  runThreads?: Record<string, ThreadItem[]>
  /** Runs' background jobs as main puts them on their rows (the dot's running tasks), by run id. */
  runJobs?: Record<string, BackgroundJob[]>
  /** Runs' cost as main puts it on their rows and threads, by run id; absent: none read. */
  runCosts?: Record<string, SessionCost>
  /** Tickets attached to Orbit runs, by run id. */
  runTickets?: Record<string, LinearTicket[]>
  /** Outside sessions' task lists, by outside id, as their records leave them. */
  taskLists?: Record<string, TaskStep[]>
  /** Runs Chad marked done: run id to ISO time. */
  runsDone?: Record<string, string>
  /** Claude's settings file as the approval hook finds it; absent: readable, so the hook follows the setting. */
  approvalHook?: 'unreadable'
  /** Whether Google Chrome is installed; absent: installed. */
  chromeInstalled?: boolean
  /**
   * Each provider's phone connection while its setting is on, as main reports it; absent: Claude 'on', and Codex
   * 'in-use' (the ChatGPT app's Control this Mac holds the Mac's one connection). Off whenever the setting is off.
   */
  remoteControl?: Partial<Record<RemoteControlProvider, RemoteControlStatus>>
  /** The phones paired with this Mac's Codex; absent: one; null: Codex cannot say. */
  remoteControlDevices?: RemoteControlDevices | null
  /** Where the ChatGPT dot stands while its setting is not off. Absent: off (no dot). */
  dot?: DotStatus
  /** OpenRouter's key and spend; none seeded: no key. */
  openrouter?: OpenRouterStatus
  /** Shifts as main keeps them; none seeded: an empty Night shift and nothing else. */
  shifts?: FixtureShifts
  /** The board row each seeded run was started under, by run id (a shift's worker under its source thread); none: none. */
  runParents?: Record<string, string>
  /** Why making a pairing code fails; absent: it makes one that works for 10 minutes. */
  remoteControlPairError?: string
  /** Codex's hook as Orbit finds it; absent: trusted, so the hook follows the setting. */
  codexApprovalHook?: 'unreadable' | 'needs_trust'
  /** The whole input of a cut approval, by approval id, as Show full input fetches it. */
  outsideApprovalInputs?: Record<string, string>
  /**
   * Tool approvals outside sessions wait on. The fixture's rows have no native refs, so `sessionId` names the outside
   * session's id (or a run's native ref).
   */
  outsideApprovals?: OutsideApproval[]
  /**
   * What cleaning up a done card's worktree reports without force, by row id; absent: 'none'. A forced cleanup of a
   * row listed here removes it ('removed', with the name and branch given); of any other row, 'none'.
   */
  worktreeCleanup?: Record<string, WorktreeCleanup>
  /** The worktree main reads for a row with Chad's access (board.worktreeOf), by row id; absent: the row's own, else none. */
  worktreeOf?: Record<string, Worktree>
  /** Storage folders that do not exist yet, so opening one fails as main's would. */
  missingStorage?: StorageKind[]
  /** The downloaded update's version; absent: none. */
  update?: string
  /** The newest published release a check finds; absent: none newer than the running version. */
  newestRelease?: string
  /** Orbit's notifications, newest first, as notifications.list returns them; absent: none. */
  notifications?: OrbitNotification[]
  /** The release history the build carries, as releaseNotes.list returns it; absent: none bundled (a dev build). */
  releaseNotes?: ReleaseNotes
  /** Each provider's usage as main's usage service last read it; absent: none read yet. */
  usage?: UsageSnapshot
  /** Standing agents and unreadable sources, in main's order, as standing.list returns them; absent: none. */
  standing?: StandingList
  /** A read-only managed agent list for the browser preview. */
  agentDrafts?: DraftList
  /** Published sites and unreadable sources, in main's order (newest updated first), as sites.list returns them; absent: none. */
  sites?: SiteList
  /** Chad's groups of sites, as sites.layout returns them; absent: none. */
  siteLayout?: SiteLayout
  /** Rolling agent hours as main counts them; absent: no agent time yet. */
  hours?: Omit<WeekHours, 'asOf' | 'timeZone'> & { asOf?: number }
  /** Folders macOS kept a run's tools from, by run id, as main reads them from its record. */
  blockedFolders?: Record<string, string[]>
  /**
   * What agent detection finds. Absent: every lookup failed (all unknown), so setup never shows and every default stays
   * Claude's, as with no detection at all.
   */
  agents?: DetectedAgents
  /** What installing each agent from Orbit ends with; absent: it works, and the agent is installed after. */
  installs?: Partial<Record<CliProvider, AgentActionResult>>
  /** What updating each agent CLI ends with; absent: it works and says it is already up to date. */
  updates?: Partial<Record<UpdatableProvider, AgentActionResult>>
  /** Whether Claude Code says it is signed in; absent: signed in. Signing in signs it in. */
  claudeAuth?: AgentAuth
  /** The models each provider's CLI listed, as main's model service last read them; absent: none read yet (the built-in list). */
  models?: DiscoveredModels
}

export const isFixtureBridge = (b: OrbitBridge): b is FixtureBridge => (b as Partial<FixtureBridge>).fixture === true

/** One stored event of a fixture run. */
export interface RunEvent {
  runId: string
  seq: number
  at: string
  event: NormalizedEvent
}

const clone = <T>(v: T): T => structuredClone(v)
let counter = 0
const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${++counter}`

/**
 * An in-memory bridge with the same behavior the UI relies on: status derived from runs and pending requests, a
 * pending request answered once, a change broadcast after every mutation. With `simulate`, runs reply after a moment.
 */
export function createFixtureBridge(seed: FixtureSeed = {}, opts: { simulate?: boolean } = {}): FixtureBridge {
  let mobile: MobileStatus = { state: seed.mobile ?? 'off', revision: 0 }
  const runs = clone(seed.runs ?? [])
  const events = clone(seed.events ?? [])
  const pending = clone(seed.pending ?? [])
  const proposals = new Map(Object.entries(clone(seed.proposals ?? {})))
  const settings = new Map(Object.entries(seed.settings ?? {}))
  const trackerPolicies = new Map<string, TrackerPolicy>()
  const contextualReplies = new Map(Object.entries(seed.contextualReplies ?? {}))
  const agents: DetectedAgents = clone(seed.agents ?? everyAgent('unknown'))
  let claudeAuth: AgentAuth = seed.claudeAuth ?? 'signed-in'
  // As main reads it: before any detection auto-picks a preferred agent.
  const onboardedAtLaunch = wasOnboarded(settings.get(ONBOARDED_KEY) ?? null, settings.get(AGENT_PREFERRED_KEY) ?? null, settings.get(ONBOARDING_PENDING_KEY) ?? null)
  // As main's startThemes: a first run with no color theme stored starts on Orbit's own of the "Mac's" light or dark,
  // here the browser's (dark where there is no matchMedia, as in jsdom).
  if (!onboardedAtLaunch && !settings.has(APPEARANCE_KEY)) {
    const light = typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: light)').matches
    settings.set(APPEARANCE_KEY, JSON.stringify({ color: SYSTEM_COLOR[light ? 'light' : 'dark'] }))
  }
  const outside = clone(seed.outside ?? [])
  const todos = clone(seed.todos ?? [])
  const suggestions = clone(seed.suggestions ?? [])
  /** What undo restores: the todo's fields before and after each change (a seeded lastEvent has no before: it was an add). */
  type TodoFields = Pick<Todo, 'text' | 'dueOn' | 'groupId' | 'state' | 'closedAt' | 'closedBy' | 'kind'> & { deleted: boolean }
  const todoFields = (t: Todo, deleted = false): TodoFields => ({
    text: t.text, dueOn: t.dueOn, groupId: t.groupId, state: t.state, closedAt: t.closedAt, closedBy: t.closedBy, kind: t.kind, deleted,
  })
  /** Each change's fields before and after, and the batch it was made in (undoBatch reverses a batch's changes). */
  const todoEvents = new Map<string, { todoId: string; before: TodoFields | null; after: TodoFields; batchId: string | null }>(
    todos.flatMap((t) => (t.lastEvent ? [[t.lastEvent.id, { todoId: t.id, before: null, after: todoFields(t), batchId: null }] as const] : [])),
  )
  const removedTodos = new Set<string>()
  /** Task groups as main keeps them: soft deleted, each with the batch that made it and the one that dissolved it. */
  const taskGroups = clone(seed.taskGroups ?? []).map((group) => ({ group, batchId: null as string | null, dissolvedBatch: null as string | null, deleted: false }))
  /** Every screen, oldest first (the seeded todos' current ones included), for the pass rate's first screen per task. */
  const screens = todos.flatMap((t) => (t.screen ? [{ todoId: t.id, verdict: t.screen.verdict, at: t.screen.at }] : []))
  let forYouPaused = seed.forYouPaused ?? null
  let tasksExtraFolders: string[] = []
  let update: UpdateState = { ...NO_UPDATE, ready: seed.update ?? null }
  let newest = seed.newestRelease ?? null
  let notifications = clone(seed.notifications ?? [])
  // A fixture download is the newest event.
  let readyAt = new Date().toISOString()
  let updateRead: string | null = null
  const listed = (): OrbitNotification[] => [
    ...(update.ready === null ? [] : [updateNotification(update.ready, updateRead === update.ready, readyAt)]),
    ...notifications,
  ]
  let usage: UsageSnapshot = seed.usage ?? {}
  const standing: StandingList = clone(seed.standing ?? { agents: [], problems: [] })
  /** When the cloud sources were last fetched, as main keeps it: never, until the first refresh. */
  let standingFetchedAt = -Infinity
  const sites: SiteList = clone(seed.sites ?? { sites: [], problems: [], collections: [], collectionProblems: [] })
  /** When ChatGPT Sites was last fetched, as main keeps it: never, until the first refresh. */
  let sitesFetchedAt = -Infinity
  /** Chad's site groups, kept like main's site_groups and site_group_members (a dissolved group's id is remembered). */
  const siteGroups: SiteGroup[] = clone(seed.siteLayout?.groups ?? [])
  const siteGroupOf = new Map(Object.entries(seed.siteLayout?.groupOf ?? {}))
  const sitePinKeys = new Set(seed.siteLayout?.pinned)
  const dissolvedSiteGroups = new Set<string>()
  const siteGroup = (id: string) => {
    const g = siteGroups.find((x) => x.id === id)
    if (g) return g
    throw new Error(dissolvedSiteGroups.has(id) ? 'That group is dissolved' : `Unknown group ${id}`)
  }
  const siteGroupSize = (groupId: string) => [...siteGroupOf.values()].filter((g) => g === groupId).length
  const dissolveSiteGroup = (id: string) => {
    for (const [key, g] of [...siteGroupOf]) if (g === id) siteGroupOf.delete(key)
    const at = siteGroups.findIndex((g) => g.id === id)
    if (at >= 0) siteGroups.splice(at, 1)
    dissolvedSiteGroups.add(id)
  }
  const checkSiteKey = (key: string) => {
    if (!isSiteKey(key)) throw new Error('Invalid site')
    return key
  }
  /** Takes a site out of its group; a group left under two sites dissolves. */
  const leaveSiteGroup = (siteKey: string) => {
    const id = siteGroupOf.get(siteKey)
    if (id === undefined) return
    siteGroupOf.delete(siteKey)
    if (siteGroupSize(id) < 2) dissolveSiteGroup(id)
  }
  /** Changes a collection site in place, as now, newest first again; tells the windows. */
  const changeSite = (collectionKey: string, id: string, expectedServer: string, change: (s: CollectionSite) => void): CollectionSite => {
    const c = sites.collections.find((x) => x.key === collectionKey)
    const site = c?.sites.find((s) => s.id === id)
    if (!c || !site) throw new Error(`Unknown site ${id}`)
    if ((c.serverIdentity ?? c.identity) !== expectedServer) throw new Error('This collection changed. Refresh, then try again.')
    change(site)
    site.updatedAt = new Date().toISOString()
    c.sites.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    emit({ kind: 'sites' })
    return site
  }
  let models: DiscoveredModels = clone(seed.models ?? {})
  /** A per-provider record as main's usage and model services hold it: only the installed providers not hidden. */
  const visibleOnly = <T>(byProvider: Partial<Record<Provider, T>>): Partial<Record<Provider, T>> => {
    const visible = installedAgents(withHidden(agents, parseHidden(settings.get(HIDDEN_KEY) ?? null)))
    return clone(Object.fromEntries(visible.flatMap((p) => (byProvider[p] ? [[p, byProvider[p]]] : []))))
  }
  const blockedFolders = new Map(Object.entries(clone(seed.blockedFolders ?? {})))
  const threads = new Map(Object.entries(clone(seed.threads ?? {})))
  const taskLists = new Map(Object.entries(clone(seed.taskLists ?? {})))
  const runsDone = new Map(Object.entries(seed.runsDone ?? {}))
  let outsideApprovals = clone(seed.outsideApprovals ?? [])
  const worktreeCleanup = new Map(Object.entries(clone(seed.worktreeCleanup ?? {})))
  const approvalsOf = (provider: Provider, sessionId: string | null) => clone(outsideApprovals.filter((a) => a.provider === provider && a.sessionId === sessionId))
  const withHeldApproval = (row: OutsideRow, sessionId: string | null): OutsideRow => {
    const held = outsideApprovals.find((a) => a.provider === row.provider && a.sessionId === sessionId)
    if (!held) return row
    return {
      ...row,
      needsYou: true,
      waitingReason: 'approval',
      ...(!row.approval && allowShown(held, false) ? { approval: { source: 'outside', id: held.id } } : {}),
    }
  }
  /** A run that continues an outside session's history (a fork, or one Orbit took over): that history comes first. */
  const runHistory = new Map<string, ThreadItem[]>(Object.entries(clone(seed.runThreads ?? {})))
  /** The board row each run started from a thread view was started under (main keeps runs.parent_ref; the fixture's rows have no native refs). */
  const runParents = new Map<string, string>(Object.entries(seed.runParents ?? {}))
  /** Shifts as main keeps them; each run's board row carries its link (shiftLinkOf). */
  const shiftData: FixtureShifts = clone(seed.shifts ?? { groups: [], items: [], runs: [] })
  /**
   * As main's shiftLinks: an item's own session, and the thread it was added from, carry its run's link ("Night shift:
   * Working"), the newest run's when there are several.
   */
  const shiftLinkOf = (r: Run): ShiftLink | undefined => {
    for (const run of shiftData.runs) {
      for (const item of run.items) {
        const role = item.runId === r.id ? 'worker' : item.sourceRunId === r.id ? 'source' : null
        if (role) return { shiftRunId: run.id, role, label: `${run.name}: ${PHASE_WORDS[item.phase]}` }
      }
    }
    return undefined
  }
  const listeners = new Set<(e: ChangeEvent) => void>()
  /** Chad's board arrangement, kept like main's board_groups and board_cards (a dissolved group is gone). */
  const boardGroups: BoardGroup[] = clone(seed.board?.groups ?? [])
  const groupOf = new Map(Object.entries(seed.board?.groupOf ?? {}))
  let pinned = [...(seed.board?.pinned ?? [])]

  const emit = (e: ChangeEvent) => {
    for (const cb of [...listeners]) cb(e)
  }
  /** A board row with its session's open checks (OutsideRow.checks, oldest first), as main's checksField adds them; none, no field. */
  const withChecks = (row: OutsideRow): OutsideRow => {
    const { checks: _, ...rest } = row
    const open = todos
      .filter((t) => t.kind === 'check' && t.state === 'open' && !removedTodos.has(t.id) && t.source && sessionRefKey(t.source.provider, t.source.nativeRef) === row.cardKey)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    return open.length ? { ...rest, checks: open.map(({ id, text }) => ({ id, text })) } : rest
  }

  /** Like main: a run's change is a sessions broadcast and its thread's. */
  const runChanged = (r: Run) => {
    emit({ kind: 'sessions' })
    emit({ kind: 'thread', key: sessionKey({ type: 'run', id: r.id }) })
  }

  const run = (id: string) => {
    const r = runs.find((x) => x.id === id)
    if (!r) throw new Error(`Unknown run ${id}`)
    return r
  }

  const clearNotices = (ref: SessionRef) => {
    const card = ref.type === 'run' ? run(ref.id) : parseCardKey(outside.find((o) => o.id === ref.id)?.cardKey ?? '')
    if (!card || ('kind' in card && card.kind !== 'session') || !card.nativeRef) return
    const link = sessionLink(card.provider, card.nativeRef)
    const kept = notifications.filter((n) => n.kind !== 'session' || n.link !== link)
    if (kept.length === notifications.length) return
    notifications = kept
    emit({ kind: 'notifications' })
  }

  const todo = (id: string) => {
    const t = todos.find((x) => x.id === id && !removedTodos.has(x.id))
    if (!t) throw new Error(`Unknown todo ${id}`)
    return t
  }

  /**
   * Applies a change to a todo like main does: the fields change, an event records them (in `batchId`, when given), the
   * list is told (unless `tell` is false, for a caller that tells once). A new text drops its screen, which only holds
   * for the text it judged. Returns the event's id.
   */
  const changeTodo = (t: Todo, kind: TodoEventKind, by: TodoActor, change: (t: Todo) => void, tell = true, batchId: string | null = null): string => {
    const before = kind === 'added' ? null : todoFields(t, removedTodos.has(t.id))
    change(t)
    if (before && t.text !== before.text) t.screen = null
    const id = nextId('todo-event')
    todoEvents.set(id, { todoId: t.id, before, after: todoFields(t, removedTodos.has(t.id)), batchId })
    t.lastEvent = { id, by, kind }
    if (tell) emit({ kind: 'todos' })
    // Like main, which reloads the board's rows on a todos change: a check's change shows on its session's card.
    if (tell && (before?.kind === 'check' || t.kind === 'check')) emit({ kind: 'outside' })
    return id
  }

  /**
   * Reverses one change like main's undoEvent: each field it changed goes back (an add, with no before, is removed from
   * the list), recorded as Chad's change. Returns whether anything changed; one already reverted records nothing.
   */
  const undoTodoEvent = (eventId: string, tell = true): boolean => {
    const e = todoEvents.get(eventId)
    if (!e) throw new Error(`Unknown todo event ${eventId}`)
    const t = todos.find((x) => x.id === e.todoId)!
    const now = todoFields(t, removedTodos.has(t.id))
    const target: TodoFields = { ...now }
    if (!e.before) target.deleted = true
    else for (const key of Object.keys(e.before) as (keyof TodoFields)[]) if (e.before[key] !== e.after[key]) Object.assign(target, { [key]: e.before[key] })
    if ((Object.keys(now) as (keyof TodoFields)[]).every((key) => target[key] === now[key])) return false
    changeTodo(
      t,
      undoKind(now, target),
      'chad',
      (x) => {
        const { deleted, ...fields } = target
        Object.assign(x, fields)
        if (deleted) removedTodos.add(x.id)
        else removedTodos.delete(x.id)
      },
      tell,
    )
    return true
  }

  /** A live task group's record, or a thrown error naming it, as main's. */
  const liveTaskGroup = (id: string) => {
    const g = taskGroups.find((x) => x.group.id === id && !x.deleted)
    if (!g) throw new Error(`Unknown task group ${id}`)
    return g
  }
  /** A todo as main lists it: its send reads failed while the run it went to has failed. */
  const listedTodo = (t: Todo): Todo => (t.sent ? { ...t, sent: { ...t.sent, failed: runs.find((r) => r.id === t.sent!.runId)?.status === 'failed' } } : t)
  /**
   * Like main's todos.list: the same window (a superset the renderer narrows to the last 7 local days), open ones first
   * (newest first), then the recently closed (newest closed first).
   */
  const listedTodos = (): Todo[] => {
    const cutoff = Date.now() - CLOSED_LIST_MS
    return todos
      .filter((t) => !removedTodos.has(t.id) && (t.state === 'open' || Date.parse(t.closedAt ?? '') >= cutoff))
      .sort((a, b) => Number(a.state !== 'open') - Number(b.state !== 'open') || (b.closedAt ?? b.createdAt).localeCompare(a.closedAt ?? a.createdAt))
      .map(listedTodo)
  }
  /**
   * A task group as tasks.groups lists it, like main's listTaskGroups: its Home group only while that is live, its open
   * tasks counted, and its tasks ever sent (open or closed, not removed) less those whose session failed.
   */
  const shownGroup = (group: SeedTaskGroup): TaskGroup => {
    const members = todos.filter((t) => t.groupId === group.id && !removedTodos.has(t.id)).map(listedTodo)
    return {
      ...group,
      extraFolders: [...(group.extraFolders ?? tasksExtraFolders)],
      boardGroupId: group.boardGroupId !== null && boardGroups.some((b) => b.id === group.boardGroupId) ? group.boardGroupId : null,
      openCount: members.filter((t) => t.state === 'open').length,
      sentCount: members.filter((t) => !isUnsent(t)).length,
      kind: members.find((t) => t.state === 'open')?.kind ?? null,
    }
  }
  const liveTaskGroups = () => taskGroups.filter((g) => !g.deleted).map((g) => shownGroup(g.group))
  /** Adds a task group (name checked like main's); `batchId` lets undoBatch remove it. */
  const addTaskGroup = (name: string, by: TaskGroup['createdBy'], batchId: string | null = null): SeedTaskGroup => {
    const group: SeedTaskGroup = { id: nextId('task-group'), name: checkGroupLabel(name), folder: null, extraFolders: null, createdBy: by, createdAt: new Date().toISOString(), boardGroupId: null }
    taskGroups.push({ group, batchId, dissolvedBatch: null, deleted: false })
    return group
  }
  /** Housekeeping is off in the fixture only when the setting says so (main also reads detection). */
  const housekeepingOff = () => settings.get(HOUSEKEEPING_KEY) === HOUSEKEEPING_OFF
  /** The group's open tasks not yet sent: what its dialog screens and sends. */
  const unsentIn = (groupId: string) => {
    // Judged as listed (a failed send is unsent), returning the stored todos so a screen lands on them.
    const ids = new Set(unsentInGroup(todos.filter((t) => !removedTodos.has(t.id)).map(listedTodo), groupId).map((t) => t.id))
    return todos.filter((t) => ids.has(t.id))
  }
  /** Like main's passRate: of the tasks first screened in the last 7 days, how many were first judged ready. */
  const fixturePassRate = (): TaskPassRate => {
    const first = new Map<string, { verdict: string; at: string }>()
    for (const s of screens) if (!first.has(s.todoId)) first.set(s.todoId, s)
    const recent = [...first.values()].filter((s) => Date.parse(s.at) >= Date.now() - 7 * 86_400_000)
    return { ready: recent.filter((s) => s.verdict === 'ready').length, screened: recent.length }
  }

  /** Applies an edit's fields like main: a new kind takes the todo out of its group (a group holds one kind). */
  const setEdited = (x: Todo, next: Pick<Todo, 'text' | 'dueOn' | 'kind'>) => {
    if (next.kind !== x.kind) x.groupId = null
    Object.assign(x, next)
  }
  const isOpenTodo = (id: string) => todos.some((t) => t.id === id && !removedTodos.has(t.id) && t.state === 'open')
  const closeAs = (x: Todo, state: Todo['state'], by: TodoActor) => {
    x.state = state
    x.closedAt = new Date().toISOString()
    x.closedBy = by
  }

  /** Whether a suggested op could still apply, by main's rule: its todos are open; an add matches no open item. */
  const stillApplies = (op: ForYouOp): boolean => {
    if (op.op === 'add') {
      return !todos.some((t) => isOpenTodo(t.id) && foldText(t.text) === foldText(op.text))
    }
    return (op.op === 'merge' ? [op.keep, ...op.drop] : [op.id]).every(isOpenTodo)
  }

  /** Applies an accepted op as Tasks' change, like main's applyOp; the caller tells the list once. The fixture has no turn endings, so an add has no source. */
  const applySuggested = (op: ForYouOp) => {
    const by: TodoActor = 'for_you'
    switch (op.op) {
      case 'add': {
        const t: Todo = {
          id: nextId('todo'), text: checkText(op.text), dueOn: checkDate(op.due), origin: 'session', source: null,
          state: 'open', kind: op.kind, createdBy: by, createdAt: new Date().toISOString(), closedAt: null, closedBy: null, closeWhy: null, lastEvent: null,
          groupId: null, sent: null, screen: null,
        }
        todos.unshift(t)
        changeTodo(t, 'added', by, () => {}, false)
        return
      }
      case 'close':
        changeTodo(todo(op.id), 'closed', by, (x) => closeAs(x, 'done', by), false)
        return
      case 'merge':
        for (const id of op.drop) changeTodo(todo(id), 'merged', by, (x) => closeAs(x, 'dismissed', by), false)
        return
      case 'edit': {
        const t = todo(op.id)
        const next = { text: op.text === undefined ? t.text : checkText(op.text), dueOn: op.due === undefined ? t.dueOn : checkDate(op.due), kind: op.kind ?? t.kind }
        if (next.text !== t.text || next.dueOn !== t.dueOn || next.kind !== t.kind) changeTodo(t, 'edited', by, (x) => setEdited(x, next), false)
      }
    }
  }

  const suggestion = (id: string) => {
    const s = suggestions.find((x) => x.id === id)
    if (!s) throw new Error(`Unknown suggestion ${id}`)
    return s
  }

  const append = (runId: string, event: NormalizedEvent) => {
    const seq = events.filter((e) => e.runId === runId).length + 1
    const at = new Date().toISOString()
    events.push({ runId, seq, at, event })
    run(runId).lastEventAt = at
  }

  /**
   * A mid-session speed or effort change, as main makes it: no change, nothing to do or say; a Claude run mid-turn waits
   * for the turn to relaunch, and its thread says so.
   */
  const relaunchSetting = (runId: string, change: Partial<Pick<Run, 'model' | 'fast' | 'effort'>>) => {
    const r = run(runId)
    if (Object.entries(change).every(([k, v]) => r[k as keyof typeof change] === v)) return
    Object.assign(r, change)
    if (r.provider === 'claude' && r.status === 'running') append(runId, { type: 'speed.standard', message: SPEED_WAITS, temporary: true })
    runChanged(r)
  }

  const simulateReply = (runId: string) => {
    if (!opts.simulate) return
    setTimeout(() => {
      const r = runs.find((x) => x.id === runId)
      if (!r || r.status !== 'running') return
      append(runId, { type: 'tool.started', name: 'Read', summary: `${r.folder}/notes.md` })
      runChanged(r)
      setTimeout(() => {
        if (r.status !== 'running') return
        append(runId, { type: 'message', role: 'assistant', text: 'Done. The draft is updated in notes.md.', final: true })
        r.status = 'idle'
        r.hasOutput = true
        r.outputSeenAt = null
        runChanged(r)
      }, 900)
    }, 700)
  }


  /** Home as the fixture spells it: rows show folders under it as ~, the composer works with absolute ones. */
  const HOME = '/Users/you'

  /**
   * Attached files "saved" like main saves them: each gets a path under the attachments folder, kept as a data URL; a
   * file keeps its name.
   */
  const imageFiles = new Map<string, string>()
  const saveAttachments = (images: Attachment[] = []): StoredAttachment[] =>
    images.map((i) => {
      // Named as main names a saved copy: an id, and the extension its kind keeps, if any.
      const ext = attachmentExtension(i)
      const path = `${HOME}/Library/Application Support/Orbit/Data/attachments/${nextId('file')}${ext ? `.${ext}` : ''}`
      imageFiles.set(path, `data:${i.mediaType};base64,${i.data}`)
      return { ...attachmentKind(i), path }
    })
  /** A user message as main stores it, with its saved files when it has any. */
  const userMessage = (text: string, images: StoredAttachment[]): NormalizedEvent => ({ type: 'message', role: 'user', text, final: true, ...withImages(images) })
  /**
   * Saved files as the thread shows them, as main reads them from the provider's record: the images as data URLs, the
   * other files by name.
   */
  const threadAttachments = (images: StoredAttachment[]): { images?: string[]; files?: string[] } => ({
    ...withImages(images.flatMap((i) => (isFile(i) ? [] : (imageFiles.get(i.path) ?? [])))),
    ...withFiles(fileNames(images)),
  })
  const absolute = (folder: string) => (folder.startsWith('~') ? HOME + folder.slice(1) : folder)
  const homeRelative = (folder: string) => relativeTo(folder, HOME)

  /** A run's thread from its stored events, as main reads it from the provider's record: tool calls between texts fold. */
  const runThread = (r: Run): Thread => {
    const items: ThreadItem[] = [...(runHistory.get(r.id) ?? [])]
    const notices: Extract<ThreadItem, { kind: 'notice' }>[] = []
    const mine = events.filter((x) => x.runId === r.id)
    // A message marked not sent never reached the provider's record, so its thread has no line for it.
    const notSent = new Set(mine.flatMap((e) => (e.event.type === 'delivery.uncertain' && e.event.messageSeq !== undefined ? [e.event.messageSeq] : [])))
    for (const e of mine) {
      const ev = e.event
      const id = `${r.id}:${e.seq}`
      if (notSent.has(e.seq)) continue
      if (ev.type === 'message' && ev.final && ev.role === 'user') items.push({ kind: 'user', id, text: ev.text, at: e.at, ...threadAttachments(ev.images ?? []) })
      else if (ev.type === 'message' && ev.final) items.push({ kind: 'assistant', id, text: ev.text, at: e.at })
      else if (ev.type === 'tool.started') addToolCall(items, id, { name: ev.name, summary: ev.summary ?? '' })
      else if ((NOTICE_EVENT_TYPES as readonly string[]).includes(ev.type) && 'message' in ev) notices.push({ kind: 'notice', id, text: ev.message, at: e.at })
    }
    // Placed by time with main's own rule.
    return { items: withNotices(items, notices) }
  }

  const openPending = (runId: string) => pending.filter((p) => p.runId === runId && p.state === 'open')

  /** A run as a board row, like main's runRows. */
  const runRow = (r: Run): OutsideRow => {
    const first = events.find((e) => e.runId === r.id && e.event.type === 'message' && e.event.role === 'user')
    const at = r.lastEventAt ?? r.startedAt
    const open = openPending(r.id)
    const waitingReason = runWaitingReason(r, open.map((p) => p.kind))
    const pendingApproval = isObserved(r) ? undefined : open.find((p) => p.kind === 'approval')
    const view = pendingApproval && describePending(pendingApproval)
    const route = modelRoute(r.model, r.provider)
    const shift = shiftLinkOf(r)
    const row: OutsideRow = {
      id: r.id,
      kind: 'run',
      provider: r.provider,
      title: runDisplayTitle(r),
      sync: r.sessionSync,
      firstMessage: first?.event.type === 'message' ? first.event.text : r.title,
      folder: homeRelative(r.folder),
      extraFolders: r.extraFolders.map(homeRelative),
      lastActivityAt: at,
      lastTurn: LAST_TURN[r.status],
      recordActivityAt: at,
      processRunning: isActive(r.status),
      // As main's runOpenWays: a Claude run opens in the Claude app (the link hands it over), a Codex one in the Codex app.
      opensIn: r.provider === 'gemini' || r.provider === 'copilot' ? null : r.provider,
      resumeCommand: r.nativeRef ? resumeCommand(r, r.nativeRef) : null,
      needsYou: waitingReason !== undefined,
      ...(waitingReason ? { waitingReason } : {}),
      ...(pendingApproval && view?.kind === 'approval' && !view.acceptBlocked
        ? { approval: { source: 'pending', id: pendingApproval.id } }
        : {}),
      seenAt: r.outputSeenAt,
      markedDoneAt: runsDone.get(r.id) ?? null,
      parentId: boardParent(runParents.get(r.id)),
      cardKey: sessionCardKey(r.provider, r.nativeRef, r.id),
      ...(seed.runJobs?.[r.id]?.length ? { jobs: clone(seed.runJobs[r.id]!) } : {}),
      ...(seed.runCosts?.[r.id] ? { cost: clone(seed.runCosts[r.id]!) } : {}),
      ...(seed.runTickets?.[r.id]?.length ? { tickets: clone(seed.runTickets[r.id]!) } : {}),
      // As main's routeField: a run on a routed model (OpenRouter's) carries the route for its mark.
      ...(route ? { route } : {}),
      // As main's shiftLinks: an item's own session, and the thread it was added from, carry its run's link.
      ...(shift ? { shift } : {}),
    }
    return withHeldApproval(row, r.nativeRef)
  }

  const boardGroup = (id: string) => {
    const g = boardGroups.find((x) => x.id === id)
    if (!g) throw new Error(`Unknown group ${id}`)
    return g
  }
  const sizeOf = (groupId: string) => [...groupOf.values()].filter((g) => g === groupId).length
  /** Takes a card out of its group; a group left under two members dissolves (its pin goes with it). */
  const leaveGroup = (cardKey: string) => {
    const id = groupOf.get(cardKey)
    if (id === undefined) return
    groupOf.delete(cardKey)
    if (sizeOf(id) < 2) dissolve(id)
  }
  const dissolve = (id: string) => {
    for (const [key, g] of [...groupOf]) if (g === id) groupOf.delete(key)
    boardGroups.splice(boardGroups.findIndex((g) => g.id === id), 1)
    pinned = pinned.filter((k) => k !== groupCardKey(id))
  }
  /** Like main's settle: members carry no pin. An unpinned group takes the tab place of its first pinned member. */
  const settle = () => {
    const placed = new Set(pinned)
    pinned = pinned.flatMap((k) => {
      const groupId = groupOf.get(k)
      if (groupId === undefined) return [k]
      const groupKey = groupCardKey(groupId)
      if (placed.has(groupKey)) return []
      placed.add(groupKey)
      return [groupKey]
    })
  }
  /** Like main's dropCard: a card that left the board for good leaves its group and pins. */
  const dropCard = (cardKey: string) => {
    leaveGroup(cardKey)
    pinned = pinned.filter((k) => k !== cardKey && k !== childPinKey(cardKey))
  }

  /** A child's recorded parent while that row is still on the board (a run or an outside session); else none. */
  const boardParent = (id: string | undefined): string | null => {
    if (!id) return null
    return outside.some((o) => o.id === id) || runs.some((r) => r.id === id) ? id : null
  }

  /** What a new session under a card starts with, built like main's sessions.childDefaults. */
  const childDefaults = (ref: SessionRef): ChildDefaults => {
    const r = ref.type === 'run' ? run(ref.id) : null
    const o = ref.type === 'outside' ? outside.find((x) => x.id === ref.id) : undefined
    if (!r && !o) throw new Error(`Unknown session ${ref.id}`)
    const provider = r?.provider ?? o!.provider
    const working = r ? isActive(r.status) : o!.lastTurn === 'in_progress'
    // Like main: the parent's own provider forks natively once its turn ends; the other carries its readable record.
    const readable = r !== null || threads.has(o!.id)
    const blocked = (to: Run['provider']): string | null =>
      to === 'copilot' || provider === 'copilot' ? 'Copilot sessions do not support forks' :
        to === 'dot' ? FORK_INTO_DOT : to === provider ? (working ? FORK_MID_TURN : null) : readable ? null : FORK_UNREADABLE
    return {
      parent: ref,
      provider,
      model: r ? (findModel(r.model, provider)?.id ?? DEFAULT_MODEL[provider].model) : DEFAULT_MODEL[provider].model,
      fast: r?.fast ?? false,
      effort: r?.effort ?? null,
      folder: r ? absolute(r.folder) : o!.folder === null ? null : absolute(o!.folder),
      extraFolders: r ? [...r.extraFolders] : [],
      forkBlocked: { claude: blocked('claude'), codex: blocked('codex'), gemini: blocked('gemini'), copilot: blocked('copilot'), dot: blocked('dot') },
      live: working,
    }
  }

  /** Where an outside row runs: its app, else a terminal. */
  const startedInOf = (o: OutsideRow) => o.opensIn === 'codex' ? 'codex_app' : o.opensIn === 'claude' ? 'claude' : 'terminal'
  const placeOf = (o: OutsideRow) => OUTSIDE_PLACE[startedInOf(o)]

  /** Replies held until a session's turn ends; the fixture's turns never end, so they stay held. */
  const heldReplies = new Map<string, HeldReply>()

  /** A run's open uncertain delivery as its thread shows it, like main's: the message it names, else its last. */
  const undelivered = (runId: string): Pick<SessionThread, 'delivery'> => {
    const mine = events.filter((e) => e.runId === runId)
    const open = mine[openDeliveryIndex(mine.map((e) => e.event))]
    if (open?.event.type !== 'delivery.uncertain') return {}
    const { messageSeq, text, resend } = open.event
    const sent = mine.findLast((e) => e.seq <= (messageSeq ?? open.seq) && e.event.type === 'message' && e.event.role === 'user')?.event
    const message = sent?.type === 'message' ? sent : null
    return { delivery: { seq: open.seq, text: message?.text ?? text, images: clone(message?.images ?? []), canResend: resend !== 'none' } }
  }

  /** What the thread view shows, built like main's sessions.thread. */
  const sessionThread = (ref: SessionRef): SessionThread => {
    const contextualReply = !housekeepingOff() && settings.get(SUGGESTED_REPLIES_KEY) !== 'off'
      ? contextualReplies.get(sessionKey(ref))
      : undefined
    if (ref.type === 'run') {
      const r = run(ref.id)
      const row = runRow(r)
      const approvals = approvalsOf(r.provider, r.nativeRef)
      const open = openPending(r.id)
      const status = runHeader(r, openKinds(open.map((p) => p.kind), approvals.length), Date.now())
      return {
        ref,
        provider: r.provider,
        title: runDisplayTitle(r),
        sync: r.sessionSync,
        renamable: r.nativeRef !== null,
        // Like main: a provider that runs nowhere on this Mac (the dot) has no folder.
        folder: PROVIDER_TRAITS[r.provider].local ? row.folder : null,
        extraFolders: row.extraFolders,
        status,
        statusKind: status === WORKING ? 'working' : status === WAITING_FOR_YOU && row.needsYou ? 'needs_you' : null,
        working: isActive(r.status),
        ...(contextualReply ? { contextualReply: clone(contextualReply) } : {}),
        stoppable: PROVIDER_TRAITS[r.provider].stoppable,
        shell: PROVIDER_TRAITS[r.provider].shell,
        thread: runThread(r),
        ...undelivered(r.id),
        run: clone(r),
        pending: clone(open),
        approvals,
        sessionLink: runLink(r),
        opensIn: row.opensIn,
        resumeCommand: row.resumeCommand,
        ...(row.cost ? { cost: clone(row.cost) } : {}),
        ...(row.tickets ? { tickets: row.tickets } : {}),
        reply: { mode: 'continue', message: null },
        held: [],
        shells: [],
        shellsKey: sessionKey(ref),
        queued: [],
        tasks: null,
        ...(blockedFolders.has(r.id) ? { blockedFolders: clone(blockedFolders.get(r.id)!) } : {}),
      }
    }
    const fixtureTasks = (steps: typeof taskLists extends Map<string, infer T> ? T | undefined : never, working: boolean, own: typeof FIXTURE_JOBS) => {
      const jobs = own.length ? own : working ? FIXTURE_JOBS : []
      return steps || jobs.length ? { steps: clone(steps ?? []), turnOpen: working, jobs: clone(jobs) } : null
    }
    const o = outside.find((x) => x.id === ref.id)
    if (!o) throw new Error(`Unknown session ${ref.id}`)
    const card = parseCardKey(o.cardKey)
    const desktop = o.provider === 'claude' && o.opensIn === 'claude'
    const working = o.lastTurn === 'in_progress'
    const steps = taskLists.get(o.id)
    const activity = Date.parse(activityAt(o))
    return {
      ref,
      ...(!working && !o.needsYou && threads.get(o.id)?.items.length && (!o.seenAt || Date.parse(o.seenAt) < activity) ? { unseenOutside: { at: activity } } : {}),
      provider: o.provider,
      title: o.title ?? o.firstMessage,
      sync: o.sync,
      renamable: true,
      folder: o.folder,
      extraFolders: [],
      ...(o.worktree ? { worktree: clone(o.worktree) } : {}),
      ...(o.tickets?.length ? { tickets: clone(o.tickets) } : {}),
      ...(o.cost ? { cost: clone(o.cost) } : {}),
      ...(o.git ? { git: clone(o.git) } : {}),
      // Like main (outside/file.ts): the board row's step, only while its turn runs.
      ...(working && o.step ? { step: clone(o.step) } : {}),
      statusKind: working ? 'working' : o.needsYou ? 'needs_you' : null,
      status: working
        ? WORKING
        : o.needsYou
          ? WAITING_FOR_YOU
          : { text: `Finished in ${placeOf(o)}`, tone: 'tertiary' },
      working: false,
      answerComplete: o.lastTurn === 'completed',
      ...(contextualReply ? { contextualReply: clone(contextualReply) } : {}),
      stoppable: PROVIDER_TRAITS[o.provider].stoppable,
      shell: PROVIDER_TRAITS[o.provider].shell,
      thread: clone(threads.get(o.id) ?? null),
      run: null,
      // The fixture's working sessions show two background jobs; a session with stored jobs shows its own, list or not.
      tasks: fixtureTasks(steps, working, o.jobs ?? []),
      pending: [],
      approvals: approvalsOf(o.provider, o.id),
      sessionLink: card?.kind === 'session' ? runLink(card) : null,
      opensIn: o.opensIn,
      resumeCommand: o.resumeCommand,
      // A desktop session the fixture treats as open in Claude: the reply goes into it there.
      reply: desktop
        ? { mode: 'continue', message: `Sends into the session open in ${placeOf(o)}, as a message from Orbit` }
        : working
          ? { mode: 'hold', message: `Still working in ${placeOf(o)}: your reply sends when it is quiet` }
          : { mode: 'continue', message: null },
      held: heldReplies.has(o.id) ? [clone(heldReplies.get(o.id)!)] : [],
      shells: [],
      shellsKey: sessionKey(ref),
      queued: [],
    }
  }

  /**
   * A new run Orbit drives, starting with `text` (after `history`, when it continues an outside session, whose
   * native ref it carries).
   */
  const startBoardRun = (input: AgentChoice & { folder: string; extraFolders?: string[]; permissionProfile: Run['permissionProfile']; text: string; images?: StoredAttachment[]; nativeRef?: string }, history: ThreadItem[] = [], outside: Run['outside'] = null, parent?: string) => {
    const now = new Date().toISOString()
    const origin = outside ? 'external' : 'orbit'
    const r: Run = {
      id: nextId('run'),
      provider: input.provider,
      model: input.model,
      effort: input.effort,
      fast: input.fast,
      permissionProfile: input.permissionProfile,
      folder: input.folder,
      extraFolders: input.extraFolders ?? [],
      // Like main: a run Orbit starts decided its folders, even as none.
      extraFoldersSet: origin === 'orbit',
      nativeRef: input.nativeRef ?? crypto.randomUUID(),
      origin,
      status: 'running',
      error: null,
      startedAt: now,
      lastEventAt: now,
      endedAt: null,
      hasOutput: false,
      outputSeenAt: null,
      title: input.text.slice(0, 60) || attachmentsTitle(input.images),
      generatedTitle: null,
      sessionTitle: null,
      sessionSync: null,
      waitsOnYou: false,
      outside,
    }
    runs.push(r)
    if (parent) runParents.set(r.id, parent)
    if (history.length > 0) runHistory.set(r.id, history)
    append(r.id, userMessage(input.text, input.images ?? []))
    runChanged(r)
    simulateReply(r.id)
    return r
  }

  const threadUpdates = new ThreadUpdates()
  const addresses = new Map<string, string>()
  const edges = new Map<string, Set<string>>()
  const bridge: FixtureBridge = {
    links: {
      address: async (kind, key) => {
        for (const [url, value] of addresses) if (value === key && url.startsWith(`orbit://${kind}/`)) return url
        const url = `orbit://${kind}/${kind !== 'site' && /^[a-z0-9_-]+$/i.test(key) ? key : 'local_' + addresses.size}`
        addresses.set(url, key)
        return url
      },
      key: async url => addresses.get(url) ?? null,
      task: async id => listedTodos().find(t => t.id === id && t.state !== 'dismissed')?.text ?? null,
      reminders: async () => [],
      list: async url => [...edges.get(url) ?? []].map(url => ({ url, source: 'manual' as const })),
      change: async (a, b, action) => {
        const existed = edges.get(a)?.has(b)
        for (const [from, to] of [[a, b], [b, a]]) {
          const adjacent = edges.get(from) ?? new Set<string>()
          if (action === 'link') adjacent.add(to)
          else adjacent.delete(to)
          edges.set(from, adjacent)
        }
        return !!existed !== (action === 'link')
      },
    },
    pluginSurface: {
      openReference: async () => {},
      open: async () => ({ returnAvailable: false }),
      layout: async () => {},
      close: async () => {},
      returnToConversation: async () => null,
    },
    plugins: {
      catalog: async () => ({ releases: {}, failed: [] }),
      preview: async () => undefined,
      reviewInstalled: async () => { throw new Error('Unavailable') },
      revokeTrust: async () => [],
      retryTrust: async () => [],
      list: async () => [],
      inspectRelease: async () => { throw new Error('Plugin releases are unavailable in the browser preview') },
      cancel: async () => {},
      confirm: async () => [],
      setEnabled: async () => [],
      rollback: async () => [],
      remove: async () => [],
    },
    ...(seed.agentDrafts ? { portable: readonlyAgents(seed.agentDrafts) } : {}),
    fixture: true,
    inApplications: true,
    // Every word as a case-insensitive substring, like the real index; dismissed decisions are left out.
    addOutside: (row) => {
      outside.push(clone(row))
      emit({ kind: 'outside' })
    },
    setForYouPaused: (reason) => {
      forYouPaused = reason
      emit({ kind: 'foryou' })
    },
    foryou: {
      // A canned reply (after a moment when simulating, like a short model turn); refused like main while Tasks is off.
      tell: async (text, _images) => {
        if (settings.get(FOR_YOU_MODE_KEY) === 'off') throw new Error('Tasks is off')
        if (!text.trim()) throw new Error('Invalid message')
        if (opts.simulate) await new Promise((r) => setTimeout(r, 600))
        return { reply: `Noted: "${text.trim()}". Nothing on the list needed to change.` }
      },
      extraFolders: async () => [...tasksExtraFolders],
      // Like main: a group with no list of its own lists these, so the tab hears of the change.
      setExtraFolders: async (folders) => {
        tasksExtraFolders = [...folders]
        emit({ kind: 'todos' })
        return [...folders]
      },
      status: async () => ({ paused: forYouPaused }),
      resume: async () => {
        if (forYouPaused === null) return
        forYouPaused = null
        emit({ kind: 'foryou' })
      },
    },
    outside: {
      list: async (ids) => clone(outside.filter((row) => !ids || ids.includes(row.id)).map((row) => withHeldApproval(withChecks(row), row.id))).sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt)),
      markSeen: async (id, at) => {
        const o = outside.find(row => row.id === id)
        if (!o || Date.parse(activityAt(o)) !== at || (o.seenAt && Date.parse(o.seenAt) >= at)) return
        o.seenAt = new Date(at).toISOString()
        emit({ kind: 'outside', outsideIds: [id], listOnly: true, seenOnly: true })
      },
      setDone: async (id, done) => {
        const o = outside.find((x) => x.id === id)
        if (!o) throw new Error(`Unknown outside session ${id}`)
        if (done) clearNotices({ type: 'outside', id })
        o.markedDoneAt = done ? new Date().toISOString() : null
        emit({ kind: 'outside' })
      },
      open: async (id) => {
        const o = outside.find((x) => x.id === id)
        // The fixture opens nothing; it only refuses what main would.
        if (!o?.opensIn) throw new Error('This session has no app to open it in.')
        clearNotices({ type: 'outside', id })
      },
      dismiss: async (id) => {
        const at = outside.findIndex((o) => o.id === id)
        if (at >= 0) dropCard(outside.splice(at, 1)[0]!.cardKey)
        emit({ kind: 'board' })
        emit({ kind: 'outside' })
      },
      scan: async () => {},
    },
    commands: {
      // One or two from each source, so the composers' `/` menus show in the preview.
      list: async () => ({
        commands: [
          { name: 'review', description: 'Review uncommitted changes, or what you describe', source: 'codex' },
          { name: 'simplify', description: 'Review the changed code for reuse, simplification and efficiency, then fix it', source: 'claude' },
          { name: 'release-notes', description: "Draft release notes from the commits since the last tag", source: 'repo' },
          { name: 'compact', description: 'Compact the conversation', source: 'builtin', firstWord: true },
          { name: 'context', description: 'Show what fills the context window', source: 'builtin', firstWord: true },
          // The agent's own /goal, as main lists Claude's: Orbit has no goal command of its own.
          { name: 'goal', description: 'Set a goal Claude works toward', source: 'builtin', firstWord: true },
        ],
        heldElsewhere: false,
      }),
    },
    screenshots: {
      hasClipboardImage: async () => false,
      last: async () => { throw new Error('No screenshots found on your Desktop.') },
      read: async () => { throw new Error('No image available') },
    },
    files: {
      // A small tree, so the composers' `@` menus show in the preview.
      list: async () => ({
        files: ['README.md', 'package.json', 'src/main/app.ts', 'src/main/ipc.ts', 'src/renderer/App.tsx', 'src/renderer/composer/SessionComposer.tsx', 'tests/main/ipc.test.ts'],
        truncated: false,
      }),
    },
    todos: {
      list: async () => clone({ todos: listedTodos(), suggestions: suggestions.filter((s) => s.state === 'pending') }),
      create: async (input) => {
        const t: Todo = {
          id: nextId('todo'), text: checkText(input.text), dueOn: checkDate(input.dueOn), origin: 'manual', source: null,
          state: 'open', kind: input.kind ?? 'yours', createdBy: 'chad', createdAt: new Date().toISOString(), closedAt: null, closedBy: null, closeWhy: null, lastEvent: null,
          groupId: null, sent: null, screen: null,
        }
        todos.unshift(t)
        changeTodo(t, 'added', 'chad', () => {})
        return clone(t)
      },
      update: async (id, patch) => {
        const t = todo(id)
        const next = {
          text: patch.text === undefined ? t.text : checkText(patch.text),
          dueOn: patch.dueOn === undefined ? t.dueOn : checkDate(patch.dueOn),
          kind: patch.kind === undefined ? t.kind : checkKind(patch.kind),
        }
        // Like main, a patch that changes nothing writes no event.
        if (next.text === t.text && next.dueOn === t.dueOn && next.kind === t.kind) return
        changeTodo(t, 'edited', 'chad', (x) => setEdited(x, next))
      },
      close: async (id, kind = 'closed') => {
        const t = todo(id)
        const state = stateForClose(kind)
        if (t.state === state) return
        changeTodo(t, kind, 'chad', (x) => {
          x.state = state
          x.closedAt = new Date().toISOString()
          x.closedBy = 'chad'
        })
      },
      reopen: async (id) => {
        const t = todo(id)
        if (t.state === 'open') return
        changeTodo(t, 'reopened', 'chad', (x) => {
          x.state = 'open'
          x.closedAt = null
          x.closedBy = null
        })
      },
      undo: async (eventId) => {
        undoTodoEvent(eventId)
      },
      // Like main: resolves to the id of the event that records the delete.
      remove: async (id) => changeTodo(todo(id), 'dismissed', 'chad', (x) => void removedTodos.add(x.id)),
      // The fixture opens nothing; it only refuses what main would.
      openSource: async (id) => {
        if (!todo(id).source?.opens) throw new Error('This session has no app to open it in.')
      },
      // Like main: a pending suggestion applies (or goes stale), and the list is told once; any other state is left alone.
      acceptSuggestion: async (id) => {
        const s = suggestion(id)
        if (s.state !== 'pending') return
        if (stillApplies(s.op)) {
          applySuggested(s.op)
          s.state = 'accepted'
        } else s.state = 'stale'
        emit({ kind: 'todos' })
      },
      dismissSuggestion: async (id) => {
        const s = suggestion(id)
        if (s.state !== 'pending') return
        s.state = 'dismissed'
        emit({ kind: 'todos' })
      },
    },
    // Task groups in memory, by main's rules. Group similar and the screen stand in for housekeeping: tasks group by
    // the session they came from (Manual ones together), and a screen reads ready for an even-length text, needs detail
    // otherwise, so the preview shows each state. A send starts fixture sessions.
    tasks: {
      groups: async () => clone({ groups: liveTaskGroups(), passRate: fixturePassRate() }),
      // Like main: the todos move into the new group in the same change; an unknown one refuses it all.
      createGroup: async (name, todoIds = []) => {
        const moving = todoIds.map(todo)
        if (new Set(moving.map((t) => t.kind)).size > 1) throw new Error('A task can only join a group of its own kind')
        const g = addTaskGroup(name, 'chad')
        for (const t of moving) if (t.groupId !== g.id) changeTodo(t, 'edited', 'chad', (x) => void (x.groupId = g.id), false)
        emit({ kind: 'todos' })
        return clone(shownGroup(g))
      },
      setGroupExtraFolders: async (id, folders) => {
        const { group } = liveTaskGroup(id)
        group.extraFolders = [...folders]
        emit({ kind: 'todos' })
        return [...folders]
      },
      renameGroup: async (id, name) => {
        const { group } = liveTaskGroup(id)
        group.name = checkGroupLabel(name)
        const home = boardGroups.find((b) => b.id === shownGroup(group).boardGroupId)
        if (home) home.label = group.name
        emit({ kind: 'todos' })
        if (home) emit({ kind: 'board' })
      },
      setGroupFolder: async (id, folder) => {
        if (folder !== null && !folder.startsWith('/')) throw new Error('Invalid folder')
        liveTaskGroup(id).group.folder = trimmedText(folder)
        emit({ kind: 'todos' })
      },
      dissolveGroup: async (id) => {
        const g = liveTaskGroup(id)
        const batchId = nextId('batch')
        for (const t of todos.filter((x) => x.groupId === id && !removedTodos.has(x.id))) changeTodo(t, 'edited', 'chad', (x) => void (x.groupId = null), false, batchId)
        g.deleted = true
        g.dissolvedBatch = batchId
        emit({ kind: 'todos' })
        return batchId
      },
      move: async (todoId, groupId) => {
        const t = todo(todoId)
        const next = groupId === null ? null : shownGroup(liveTaskGroup(groupId).group)
        if (t.groupId === (next?.id ?? null)) return
        if (next?.kind && next.kind !== t.kind) throw new Error('A task can only join a group of its own kind')
        changeTodo(t, 'edited', 'chad', (x) => void (x.groupId = next?.id ?? null))
      },
      groupSimilar: async (kind) => {
        if (housekeepingOff()) throw new Error(GROUP_NEEDS_HOUSEKEEPING)
        // Like main: the GROUP_SIMILAR_MAX newest open tasks in no group, and only groups with open tasks to join.
        const all = todos
          .filter((x) => isOpenTodo(x.id) && x.groupId === null && x.kind === kind)
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
          .map((x) => x.id)
        const ungrouped = all.slice(0, GROUP_SIMILAR_MAX)
        const counts = { considered: ungrouped.length, total: all.length }
        const buckets = new Map<string, string[]>()
        for (const id of ungrouped) {
          const title = todo(id).source?.title
          const name = title ? fitGroupLabel(title) : 'Manual tasks'
          buckets.set(name, [...(buckets.get(name) ?? []), id])
        }
        // The buckets stand in for the housekeeping answer, applied by main's own rules.
        const targets = liveTaskGroups().filter((g) => g.kind === kind)
        const plan = planGrouping({ groups: [...buckets].map(([name, ids]) => ({ name, ids, existing: null })) }, new Set(ungrouped), targets)
        if (!plan.create.length && !plan.join.length) return { batchId: null, created: 0, joined: 0, ...counts }
        const batchId = nextId('batch')
        const placements = [...plan.create.map((c) => ({ groupId: addTaskGroup(c.name, 'housekeeping', batchId).id, ids: c.ids })), ...plan.join]
        for (const p of placements) for (const id of p.ids) changeTodo(todo(id), 'edited', 'chad', (x) => void (x.groupId = p.groupId), false, batchId)
        emit({ kind: 'todos' })
        return { batchId, created: plan.create.length, joined: placements.reduce((n, p) => n + p.ids.length, 0), ...counts }
      },
      undoBatch: async (batchId) => {
        let changed = false
        for (const g of taskGroups) {
          if (g.deleted && g.dissolvedBatch === batchId) {
            g.deleted = false
            g.dissolvedBatch = null
            changed = true
          }
        }
        // Like main: a move is reversed only while its todo is still where the batch put it.
        const movedSince = (e: { todoId: string; before: TodoFields | null; after: TodoFields }) =>
          e.before !== null && e.before.groupId !== e.after.groupId && todo(e.todoId).groupId !== e.after.groupId
        const batch = [...todoEvents].filter(([, e]) => e.batchId === batchId && !movedSince(e)).map(([id]) => id)
        for (const id of batch.reverse()) if (undoTodoEvent(id, false)) changed = true
        // Like main: a group the batch made goes only once no task is left in it (one Chad moved in since keeps it).
        for (const g of taskGroups) {
          if (!g.deleted && g.batchId === batchId && !todos.some((t) => t.groupId === g.group.id && !removedTodos.has(t.id))) {
            g.deleted = true
            changed = true
          }
        }
        if (changed) emit({ kind: 'todos' })
      },
      screen: async (groupId) => {
        liveTaskGroup(groupId)
        const out: Record<string, TaskScreenResult> = {}
        // Like main, the list is told as each call of SCREEN_CHUNK lands, not once at the end.
        let recorded = 0
        for (const t of unsentIn(groupId).filter((x) => x.origin === 'session')) {
          if (t.screen) out[t.id] = clone(t.screen)
          else if (housekeepingOff()) out[t.id] = { error: NOT_SCREENED_OFF }
          else {
            const ready = t.text.length % 2 === 0
            const screen: TaskScreen = {
              id: nextId('screen'),
              verdict: ready ? 'ready' : 'needs_detail',
              reason: ready ? 'An agent can do this in its folder now.' : 'It does not say where the change goes.',
              rewrite: ready ? null : `${t.text} (in src/)`,
              at: new Date().toISOString(),
            }
            t.screen = screen
            screens.push({ todoId: t.id, verdict: screen.verdict, at: screen.at })
            out[t.id] = clone(screen)
            if (++recorded % SCREEN_CHUNK === 0) emit({ kind: 'todos' })
          }
        }
        if (recorded % SCREEN_CHUNK) emit({ kind: 'todos' })
        return out
      },
      // The fixture's todos carry no source folder, so each task runs in the group's folder when it has one.
      sendPreview: async (groupId) => {
        // Its folders all exist, so no row has an error and the group's folder is never gone.
        const { folder } = liveTaskGroup(groupId).group
        const rows = unsentIn(groupId).map((t): SendPreviewRow => ({ todoId: t.id, folder, folderState: folder ? 'group' : 'none', sourceGone: false, error: null }))
        return { rows, groupFolderGone: false }
      },
      send: async (req) => {
        const { group } = liveTaskGroup(req.groupId)
        const { provider, model } = req.choice
        if (!findModel(model, provider)) throw new Error(`Unknown ${provider} model ${model}`)
        const folder = req.folder ?? group.folder
        const out: SendResult = { started: [], failed: [], boardGroupId: null }
        for (const todoId of new Set(req.todoIds)) {
          const t = isOpenTodo(todoId) ? todo(todoId) : null
          if (!t) {
            out.failed.push({ todoId, error: 'It is no longer open' })
            continue
          }
          if (t.groupId !== group.id) {
            out.failed.push({ todoId, error: 'It is no longer in this group' })
            continue
          }
          if (!isUnsent(listedTodo(t))) {
            out.failed.push({ todoId, error: 'It was already sent' })
            continue
          }
          if (folder === null) {
            out.failed.push({ todoId, error: 'It has no folder: choose a folder for the group' })
            continue
          }
          const r = startBoardRun({ ...req.choice, folder, permissionProfile: req.permissionProfile, text: `${t.text}\n\nWhen done, say so plainly in your final message.` })
          t.sent = { runId: r.id, at: new Date().toISOString(), failed: false }
          out.started.push({ todoId, runId: r.id })
        }
        // Like main's gatherOnHome: join the live Home group, else group this send's new sessions alone.
        const cardOf = (runId: string) => {
          const r = runs.find((x) => x.id === runId)
          return r ? sessionCardKey(r.provider, r.nativeRef, r.id) : null
        }
        const fresh = out.started.map((s) => cardOf(s.runId)).filter((k): k is string => k !== null)
        const live = shownGroup(group).boardGroupId
        if (live) {
          for (const key of fresh) if (sizeOf(live) < GROUP_KEYS_MAX) groupOf.set(key, live)
          out.boardGroupId = live
        } else if (fresh.length) {
          const keys = [...new Set(fresh)].slice(0, GROUP_KEYS_MAX)
          out.boardGroupId = keys.length >= 2 ? (await bridge.board.group(keys, group.name)).id : null
          group.boardGroupId = out.boardGroupId
        }
        emit({ kind: 'todos' })
        if (out.started.length) {
          emit({ kind: 'board' })
          emit({ kind: 'sessions' })
        }
        return clone(out)
      },
    },
    // Voice in the fixture: turn by turn everywhere, no live voices, and no transcription (no main process here).
    voice: {
      availability: async () => ({ engine: 'turns', reason: 'Live voice needs the app' }),
      liveVoices: async () => null,
      startLive: async () => {
        throw new Error('Live voice needs the app')
      },
      stopLive: async () => {},
      sttStart: async () => {
        throw new Error('Dictation needs the app')
      },
      sttAudio: () => {},
      sttFinish: async () => '',
      sttCancel: () => {},
      onEvent: () => () => {},
    },
    search: async (query, folder) => {
      const terms = searchTerms(query.toLowerCase())
      const scope = folder === undefined ? undefined : searchFolderPath(folder, HOME)
      if (terms.length === 0 && scope === undefined) return { sessions: [], tasks: [], sites: [], agents: [] }
      const holds = (text: string) => terms.every((t) => text.toLowerCase().includes(t))
      const messages = new Map<string, ReturnType<typeof messageExcerpt>>()
      if (terms.some(hasTrigram)) {
        for (const { runId, event } of events) {
          if (event.type !== 'message') continue
          const text = recordedMessageText(event)
          if (holds(text)) messages.set(runId, messageExcerpt(event.role, text, terms))
        }
      }
      const sessions = oneRowPerCard([...outside, ...runs.map(runRow)])
        .filter((r) => scope === undefined || (!!r.folder && searchFolderPath(r.folder, HOME) === scope))
        .flatMap(r => {
          const message = r.kind === 'run' && messages.get(r.id)
          if (message) return [{ ...sessionHit(r), message }]
          return holds([rowTitle(r), r.firstMessage, r.folder ?? ''].join('\n')) ? [sessionHit(r)] : []
        })
        .sort((a, b) => Number(holds(b.title)) - Number(holds(a.title)) || b.activityAt.localeCompare(a.activityAt))
        .slice(0, SESSION_HITS_MAX)
      if (scope !== undefined) return { sessions, tasks: [], sites: [], agents: [] }
      return { sessions, ...searchLists(query, { todos: listedTodos(), today: todayLocal(), sites, standing }) }
    },
    runs: {
      setFast: async (runId, fast) => relaunchSetting(runId, { fast }),
      setEffort: async (runId, effort) => relaunchSetting(runId, { effort }),
      // As main moves it (choiceForModel): a level or Fast the new model lacks resets.
      setModel: async (runId, model) => {
        const r = run(runId)
        const { effort, fast } = choiceForModel(model, r.fast, r, r.provider)
        relaunchSetting(runId, { model, effort, fast })
      },
      proposals: async (runId) => proposals.get(runId) ?? [],
      // As main answers one: it ends once, and the panel reads the run's list again.
      answerProposal: async (runId, id) => {
        const open = proposals.get(runId) ?? []
        if (!open.some((p) => p.id === id)) return false
        proposals.set(runId, open.filter((p) => p.id !== id))
        emit({ kind: 'managed-request', runId })
        return true
      },
      continue: async (runId, text, images) => {
        const r = run(runId)
        append(runId, userMessage(text, saveAttachments(images)))
        r.status = 'running'
        r.error = null
        runChanged(r)
        simulateReply(runId)
      },
      // Same claim as main: the open delivery is resolved before anything is sent.
      resolveDelivery: async (runId, action, deliverySeq) => {
        const mine = events.filter((e) => e.runId === runId)
        const open = mine[openDeliveryIndex(mine.map((e) => e.event))]
        if (open?.event.type !== 'delivery.uncertain' || (deliverySeq !== undefined && open.seq !== deliverySeq)) return { ok: false }
        append(runId, { type: 'delivery.resolved', ...(open.event.savedForRetry && { savedMessageSeq: open.event.messageSeq }) })
        if (action === 'resend') await bridge.runs.continue(runId, open.event.text)
        else runChanged(run(runId))
        return { ok: true }
      },
      interrupt: async (runId) => {
        const r = run(runId)
        if (r.status === 'failed' || r.status === 'completed') return
        r.status = 'interrupted'
        for (const p of pending) if (p.runId === runId && p.state === 'open') p.state = 'expired'
        runChanged(r)
      },
      markSeen: async (runId) => {
        const r = run(runId)
        if (!r.hasOutput || r.outputSeenAt) return
        r.outputSeenAt = new Date().toISOString()
        runChanged(r)
      },
    },
    pending: {
      answer: async (pendingId) => {
        const p = pending.find((x) => x.id === pendingId)
        if (!p) return { ok: false, reason: 'not_found' }
        if (p.state === 'expired') return { ok: false, reason: 'expired' }
        if (p.state !== 'open') return { ok: false, reason: 'already_answered' }
        p.state = 'answered'
        runChanged(run(p.runId))
        return { ok: true }
      },
    },
    tracker: {
      policy: async (scope) => trackerPolicies.get(JSON.stringify(scope)) ?? { rules: {} },
      savePolicy: async (scope, policy) => { trackerPolicies.set(JSON.stringify(scope), policy); return policy },
    },
    settings: {
      get: async (key) => settings.get(key) ?? null,
      set: async (key, value, expected) => {
        if (expected !== undefined && (settings.get(key) ?? null) !== expected) throw new Error('This setting changed. Check its current value and try again.')
        if (housekeepingSetting(key) && settings.get(key) !== value) contextualReplies.clear()
        settings.set(key, value)
        emit({ kind: 'settings', key })
        // As main does: hiding or showing a provider reads usage again.
        if (key === HIDDEN_KEY) emit({ kind: 'usage' })
        // As main does: turning remote control on or off changes that provider's phone connection.
        const phone = REMOTE_CONTROL_PROVIDERS.find((p) => REMOTE_CONTROL_KEYS[p] === key)
        if (phone) emit({ kind: 'remoteControl', provider: phone })
      },
    },
    agents: {
      // As main does: with exactly one agent installed and no usable preferred one, it is stored before the answer.
      detect: async (fresh) => {
        // Before setup's Continue, the pick first marks setup pending.
        const onboarded = onboardedAtLaunch || settings.has(ONBOARDED_KEY)
        const state = setupState(agents, settings.get(AGENT_PREFERRED_KEY) ?? null)
        if (state.kind === 'auto') {
          if (!onboarded) settings.set(ONBOARDING_PENDING_KEY, '1')
          settings.set(AGENT_PREFERRED_KEY, state.agent)
        }
        // As main does: a fresh detection (Check again) reads usage again.
        if (fresh) emit({ kind: 'usage' })
        return { detected: clone(agents), preferred: settings.get(AGENT_PREFERRED_KEY) ?? null, onboarded }
      },
      // As main does: an install that works leaves the agent installed, and its fresh detection reads usage again.
      install: async (provider) => {
        const result = seed.installs?.[provider] ?? { ok: true, output: '' }
        if (result.ok) agents[provider] = 'installed'
        emit({ kind: 'usage' })
        return clone(result)
      },
      update: async (provider) => clone(seed.updates?.[provider] ?? { ok: true, output: 'Already up to date.' }),
      claudeAuth: async () => claudeAuth,
      claudeSignIn: async () => {
        claudeAuth = 'signed-in'
        return { ok: true, output: '' }
      },
      // The fixture's installs and sign-ins answer at once, so there is never one to stop.
      stop: async () => {},
    },
    themes: {
      list: async () => ({ themes: [], errors: [] }),
      setGround: async () => {},
    },
    chrome: { installed: async () => seed.chromeInstalled ?? true },
    // Like main: off while the setting is off, else the seed's state; a pairing code works for 10 minutes.
    mobile: {
      status: async () => ({ ...mobile }),
      act: async (action, revision) => {
        if (revision !== mobile.revision) return
        const state = action === 'pair' ? 'pairing' : action === 'reconnect' ? 'restoring'
          : action === 'cancel' && mobile.state === 'restoring' ? 'offline' : 'off'
        mobile = action === 'enableControls' || action === 'disableControls'
          ? { ...mobile, interactive: action === 'enableControls', revision: revision + 1 }
          : { state, revision: revision + 1 }
        emit({ kind: 'mobile' })
      },
    },
    remoteControl: {
      status: async (provider) =>
        offUnlessOn(settings.get(REMOTE_CONTROL_KEYS[provider]))
          ? clone(seed.remoteControl?.[provider] ?? (provider === 'claude' ? { state: 'on' } : { state: 'in-use' }))
          : { state: 'off' },
      devices: async () => (seed.remoteControlDevices === undefined ? { paired: 1 } : clone(seed.remoteControlDevices)),
      pair: async () => {
        if (seed.remoteControlPairError) throw new Error(seed.remoteControlPairError)
        return { code: 'K7QM-4XPD', expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() }
      },
    },
    // Like main: off while the dot is turned off, else the seed's state (none seeded: off).
    dot: (() => {
      const status = async (): Promise<DotStatus> => (settings.get(DOT_ENABLED_KEY) === 'off' ? { state: 'off' } : clone(seed.dot ?? { state: 'off' }))
      return { status, refresh: status }
    })(),
    // Like main: no key until one is saved (a key that does not look like one is refused); a saved key reads the seed's spend.
    openrouter: (() => {
      let state: OpenRouterStatus = clone(seed.openrouter ?? NO_OPENROUTER)
      const status = async (): Promise<OpenRouterStatus> => clone(state)
      const set = (next: OpenRouterStatus) => {
        state = next
        emit({ kind: 'openrouter' })
        return clone(state)
      }
      return {
        status,
        refresh: status,
        saveKey: async (key: string) => {
          keyFromPaste(key)
          return set({ source: 'keychain', usage: { label: null, total: 0, daily: 0, weekly: 0, monthly: 0, limit: null, remaining: null }, error: null })
        },
        removeKey: async () => set(NO_OPENROUTER),
      }
    })(),
    // Like main, over the seeded shifts: items wait in Night shift, a custom group or Queued, and a custom group its last
    // item leaves goes away. Start turns a group's items into a run (nothing works it here: they wait), and Stop stops
    // what is working and leaves what had not started not started.
    shifts: (() => {
      const NIGHT: ShiftGroup = { id: NIGHT_GROUP_ID, name: 'Night shift', kind: 'night' }
      // A shift's change is also the board rows' (their shift links), as main broadcasts both.
      const changed = () => {
        emit({ kind: 'shifts' })
        emit({ kind: 'sessions' })
      }
      const groups = (): ShiftGroup[] => [NIGHT, ...shiftData.groups]
      const groupOf = (id: string): ShiftGroup => {
        const group = groups().find((g) => g.id === id)
        if (!group) throw new Error('That group is gone')
        return group
      }
      const itemOf = (id: string): FixtureShiftItem => {
        const item = shiftData.items.find((i) => i.id === id)
        if (!item) throw new Error('That item is gone')
        return item
      }
      const tidy = () => {
        shiftData.groups = shiftData.groups.filter((g) => shiftData.items.some((i) => i.groupId === g.id))
      }
      // As main's input checks, with its words.
      const checked = <T extends ShiftItemPatch>(patch: T): T => {
        if (patch.task !== undefined && !patch.task.trim()) throw new Error('Say what to do')
        if (patch.task !== undefined && patch.task.trim().length > SHIFT_TASK_CHARS) throw new Error(SHIFT_TASK_TOO_LONG)
        if (patch.folder !== undefined && !patch.folder.startsWith('/')) throw new Error('Choose a folder')
        if (patch.check !== undefined && /[\r\n]/.test(patch.check)) throw new Error('The check is one command line')
        return { ...patch, ...(patch.task !== undefined ? { task: patch.task.trim() } : {}), ...(patch.check !== undefined ? { check: patch.check.trim() } : {}) }
      }
      const waiting = (item: FixtureShiftItem): FixtureShiftRun['items'][number] => ({
        id: item.id,
        task: item.task,
        folder: item.folder,
        model: item.model,
        effort: item.effort,
        sourceRunId: item.sourceRunId,
        phase: 'waiting',
        phaseDetail: null,
        runId: null,
        check: null,
        changes: null,
        summary: null,
      })
      return {
        saveSchedule: async (schedule: string, shifts: string) => {
          const changes = scheduleChanges(schedule, shifts, key => settings.get(key))
          for (const [key, value] of changes) settings.set(key, value)
          for (const [key] of changes) emit({ kind: 'settings', key })
        },
        state: async (): Promise<ShiftsState> =>
          clone({
            groups: groups().map((g) => ({ ...g, items: shiftData.items.filter((i) => i.groupId === g.id).map(itemView) })),
            queued: shiftData.items.filter((i) => i.groupId === null).map(itemView),
            active: shiftData.runs.filter((r) => r.finishedAt === null).map(runView),
            past: shiftData.runs.filter((r) => r.finishedAt !== null).map(runView),
          }),
        run: async (id: string) => {
          const run = shiftData.runs.find((r) => r.id === id)
          return run ? clone(runView(run)) : null
        },
        add: async (input: NewShiftItem) => {
          const ok = checked(input)
          if (ok.groupId !== null) groupOf(ok.groupId)
          const item: FixtureShiftItem = {
            id: crypto.randomUUID(),
            task: ok.task,
            folder: ok.folder,
            model: ok.model,
            effort: ok.effort,
            check: ok.check,
            groupId: ok.groupId,
            sourceRunId: ok.sourceRunId,
          }
          shiftData.items.push(item)
          changed()
          return clone(itemView(item))
        },
        update: async (id: string, patch: ShiftItemPatch) => {
          Object.assign(itemOf(id), checked(patch))
          changed()
        },
        remove: async (id: string) => {
          shiftData.items = shiftData.items.filter((i) => i.id !== id)
          tidy()
          changed()
        },
        move: async (id: string, groupId: string | null) => {
          if (groupId !== null) groupOf(groupId)
          itemOf(id).groupId = groupId
          tidy()
          changed()
        },
        group: async (name: string, ids: string[]) => {
          const group: ShiftGroup = { id: crypto.randomUUID(), name: name.trim() || 'New group', kind: 'custom' }
          shiftData.groups.push(group)
          for (const id of ids) itemOf(id).groupId = group.id
          tidy()
          changed()
          return clone(group)
        },
        rename: async (id: string, name: string) => {
          const group = shiftData.groups.find((g) => g.id === id)
          if (!group) throw new Error('That group is gone')
          if (!name.trim()) throw new Error('Name the group')
          group.name = name.trim()
          changed()
        },
        start: async (groupId: string) => {
          const group = groupOf(groupId)
          const items = shiftData.items.filter((i) => i.groupId === groupId)
          if (items.length === 0) throw new Error(`Nothing is waiting in ${group.name}`)
          if (group.kind === 'night' && shiftData.runs.some((r) => r.kind === 'night' && r.finishedAt === null)) throw new Error('Night shift is already running')
          const run: FixtureShiftRun = {
            id: crypto.randomUUID(),
            name: group.name,
            kind: group.kind,
            startedAt: new Date().toISOString(),
            finishedAt: null,
            stopped: false,
            items: items.map(waiting),
          }
          shiftData.items = shiftData.items.filter((i) => i.groupId !== groupId)
          shiftData.runs.unshift(run)
          tidy()
          changed()
          return clone(runView(run))
        },
        stop: async (id: string) => {
          const run = shiftData.runs.find((r) => r.id === id)
          if (!run || run.finishedAt !== null) return
          run.finishedAt = new Date().toISOString()
          run.stopped = true
          for (const item of run.items) if (!SETTLED_PHASES.has(item.phase)) item.phase = item.phase === 'waiting' ? 'not_started' : 'stopped'
          changed()
        },
      }
    })(),
    // Like main: each provider's hook follows its setting (unset is on), unless the seed says how its file reads.
    approvalHook: (() => {
      const FILE: Record<HookProvider, string> = { claude: '~/.claude/settings.json', codex: '~/.codex/hooks.json' }
      const seeded = (provider: HookProvider) => (provider === 'claude' ? seed.approvalHook : seed.codexApprovalHook)
      const status = async (provider: HookProvider) => ({
        state: approvalHookOn(settings.get(APPROVAL_HOOK_KEYS[provider])) ? (seeded(provider) ?? ('installed' as const)) : ('absent' as const),
        path: FILE[provider],
      })
      return {
        status,
        set: async (provider: HookProvider, on: boolean) => {
          settings.set(APPROVAL_HOOK_KEYS[provider], on ? 'on' : 'off')
          emit({ kind: 'settings', key: APPROVAL_HOOK_KEYS[provider] })
          return status(provider)
        },
      }
    })(),
    // Like main: the default folders, and a folder that does not exist yet fails to open with Finder's reason.
    storage: {
      locations: async () => [
        { kind: 'claude' as const, path: '~/.claude/projects' },
        { kind: 'codex' as const, path: '~/.codex/sessions' },
        { kind: 'gemini' as const, path: '~/.gemini/antigravity-cli/brain' },
        { kind: 'orbit' as const, path: '~/Library/Application Support/Orbit/Data' },
      ],
      reveal: async (kind: StorageKind) => {
        if (seed.missingStorage?.includes(kind)) throw new Error('The file couldn’t be opened because it doesn’t exist.')
      },
    },
    // Like main: an answer takes the box away once, and a second answer finds it gone.
    approvals: {
      answer: async (approvalId, answer, sawFull = false) => {
        const held = outsideApprovals.find((a) => a.id === approvalId)
        if (!held) return { ok: false, reason: 'gone' }
        if (answer !== 'deny' && !allowShown(held, sawFull)) return { ok: false, reason: 'not_shown' }
        outsideApprovals = outsideApprovals.filter((a) => a.id !== approvalId)
        emit({ kind: 'outside' })
        emit({ kind: 'sessions' })
        return { ok: true }
      },
      full: async (approvalId: string) => seed.outsideApprovalInputs?.[approvalId] ?? null,
    },
    openExternal: async (url) => {
      if (!/^https?:\/\//.test(url)) throw new Error('Only http and https links open externally')
      window.open(url, '_blank', 'noopener')
    },
    isDismissedSessionLink: async () => false,
    openLink: async (href) => {
      const kind = linkKind(href)
      if (kind === 'session') throw new Error('A browser preview has no sessions to open')
      if (kind !== 'web') throw new Error('A browser preview has no files to open')
      window.open(href.trim(), '_blank', 'noopener')
    },
    // A browser has no Finder to show a file in.
    revealLink: async () => {},
    // A browser has no System Settings to open.
    openPrivacySettings: async () => {},
    updates: {
      version: async () => FIXTURE_VERSION,
      state: async () => ({ ...update }),
      // Like main: the newest release starts downloading when it is newer than the running and downloaded versions, and
      // no download is under way.
      check: async () => {
        if (newest !== null && update.downloading === null && shouldDownload(newest, newest !== FIXTURE_VERSION, update)) {
          update = { ...update, downloading: newest, failed: null }
          emit({ kind: 'update', ...update })
        }
        return { ...update }
      },
      // Like main: only a downloaded update installs; the fixture has no app to restart.
      install: async () => {
        if (update.ready === null) throw new Error('No update is downloaded yet')
      },
    },
    // Like main: marking read tells the bell only when something was unread.
    notifications: {
      list: async () => clone(listed()),
      markAllRead: async (through) => {
        const shown = (n: OrbitNotification) =>
          n.kind === 'release' ||
          (n.kind === 'update' ? n.version === through.update : through.sessions !== null && keptNoticeNumber(n) <= through.sessions)
        if (listed().every((n) => n.read || !shown(n))) return
        if (update.ready === through.update) updateRead = update.ready
        notifications = notifications.map((n) => (shown(n) ? { ...n, read: true } : n))
        emit({ kind: 'notifications' })
      },
    },
    releaseNotes: {
      list: async () => clone(seed.releaseNotes ?? { releases: null, error: null }),
    },
    setUpdate: (version) => {
      if (version !== update.ready) readyAt = new Date().toISOString()
      update = { ...update, ready: version, downloading: update.downloading === version ? null : update.downloading }
      emit({ kind: 'update', ...update })
      emit({ kind: 'notifications' })
    },
    setNewestRelease: (version) => {
      newest = version
    },
    failDownload: (message) => {
      update = { ...update, downloading: null, failed: message }
      emit({ kind: 'update', ...update })
    },
    // Older than Fable 5.2's fast mode needs, so the fixture shows the greyed Fast row.
    claudeVersion: async () => '2.1.319',
    usage: {
      get: async () => visibleOnly(usage),
    },
    // What the seed says main discovered (nothing by default: pickers then read the built-in list, as before main's
    // first read).
    models: {
      get: async () => visibleOnly(models),
    },
    // Like main: list never fetches; refresh fetches the network sources only when forced or stale, and the fixture's
    // fetch finds what it holds, so nothing changes and nothing broadcasts; open refuses a key it does not list.
    sites: {
      list: async () => clone(sites),
      refresh: async (force = false) => {
        const now = Date.now()
        if (!force && now - sitesFetchedAt < SITES_REFRESH_AFTER_MS) return
        sitesFetchedAt = now
      },
      open: async (key) => {
        if (!sites.sites.some((s) => s.key === key) && !sites.collections.some((c) => c.sites.some((s) => s.key === key && s.url))) throw new Error(`Unknown site ${key}`)
      },
      // Like a conforming server: the change lands at once and the site moves to the top; a taken name is refused.
      changeTitle: async (collectionKey, id, title, expectedServer) => clone(changeSite(collectionKey, id, expectedServer, (s) => (s.title = title))),
      changeAddress: async (collectionKey, id, name, confirmed, expectedServer) => {
        const c = sites.collections.find((x) => x.key === collectionKey)
        if (c?.addressBreaksLinks && !confirmed) throw new Error('Changing the address breaks the old link: confirm it first.')
        if (c?.sites.some((s) => s.name === name)) throw new Error(`The address ${name} is taken.`)
        return clone(
          changeSite(collectionKey, id, expectedServer, (s) => {
            if (s.url && s.name) s.url = s.url.replace(s.name, name)
            s.name = name
          }),
        )
      },
      layout: async () => clone({
        groups: siteGroups,
        groupOf: Object.fromEntries(siteGroupOf),
        ...(sitePinKeys.size ? { pinned: [...sitePinKeys] } : {}),
      }),
      pin: async (key, pinned) => {
        if (typeof pinned !== 'boolean') throw new Error('Invalid pinned')
        checkSiteKey(key)
        if (sitePinKeys.has(key) === pinned) return
        if (pinned) sitePinKeys.add(key)
        else sitePinKeys.delete(key)
        emit({ kind: 'siteGroups', pinKey: key })
      },
      pins: async () => sitePinIndex(sites)(sitePinKeys),
      // Like main: at least two distinct site keys, each leaving its old group.
      group: async (siteKeys, label) => {
        if (!Array.isArray(siteKeys) || siteKeys.length > SITE_GROUP_MAX) throw new Error('Invalid sites')
        siteKeys.forEach(checkSiteKey)
        const checked = checkGroupLabel(label)
        if (new Set(siteKeys).size !== siteKeys.length || siteKeys.length < 2) throw new Error('A group needs at least two distinct sites')
        const g: SiteGroup = { id: nextId('site-group'), label: checked }
        siteKeys.forEach(leaveSiteGroup)
        siteGroups.push(g)
        for (const key of siteKeys) siteGroupOf.set(key, g.id)
        emit({ kind: 'siteGroups' })
        return clone(g)
      },
      join: async (siteKey, groupId) => {
        checkSiteKey(siteKey)
        siteGroup(groupId)
        if (siteGroupOf.get(siteKey) === groupId) return
        if (siteGroupSize(groupId) >= SITE_GROUP_MAX) throw new Error('That group is full')
        leaveSiteGroup(siteKey)
        siteGroupOf.set(siteKey, groupId)
        emit({ kind: 'siteGroups' })
      },
      leave: async (siteKey) => {
        leaveSiteGroup(checkSiteKey(siteKey))
        emit({ kind: 'siteGroups' })
      },
      renameGroup: async (groupId, label) => {
        const checked = checkGroupLabel(label)
        siteGroup(groupId).label = checked
        emit({ kind: 'siteGroups' })
      },
      // Like main: dissolving a dissolved group changes nothing but still tells the windows.
      ungroup: async (groupId) => {
        if (!dissolvedSiteGroups.has(groupId)) siteGroup(groupId)
        dissolveSiteGroup(groupId)
        emit({ kind: 'siteGroups' })
      },
    },
    // Like main: list never fetches; refresh fetches Codex Cloud only when forced or stale, which stamps its rows as known
    // now and broadcasts the change; open refuses what has nothing to open.
    standing: {
      list: async () => clone(standing),
      // The fixture's stores are read at once, so what it holds is the list.
      held: async () => clone(standing),
      refresh: async (force = false) => {
        const now = Date.now()
        if (!force && now - standingFetchedAt < STANDING_REFRESH_AFTER_MS) return
        standingFetchedAt = now
        const at = new Date(now).toISOString()
        const fetched = standing.agents.filter((a) => a.source === 'codex-cloud' && !(a.freshness.kind === 'as-of' && a.freshness.at === at))
        for (const a of fetched) a.freshness = { kind: 'as-of', at }
        if (fetched.length > 0) emit({ kind: 'standing' })
      },
      open: async (key, runId) => {
        const agent = standing.agents.find((a) => a.key === key)
        if (!agent) throw new Error(`Unknown standing agent ${key}`)
        const target = runId === undefined ? agent : agent.runs.find((r) => r.id === runId)
        if (!target) throw new Error(`Unknown run ${runId}`)
        if (!target.opens) throw new Error(`Nothing to open for ${agent.name}`)
      },
    },
    setUsage: (snapshot) => {
      usage = snapshot
      emit({ kind: 'usage' })
    },
    setModels: (next) => {
      models = clone(next)
      emit({ kind: 'models' })
    },
    hours: {
      get: async () => ({
        asOf: Date.now(), ...clone(seed.hours ?? { agentMs: 0, previousAgentMs: 0 }),
        timeZone: parseSchedule(settings.get(SCHEDULE_KEY) ?? null).timeZone,
      }),
    },
    board: {
      markDone: async (refs) => {
        const at = new Date().toISOString()
        for (const ref of refs) {
          if (ref.type === 'run') runsDone.set(ref.id, at)
          else outside.find((row) => row.id === ref.id)!.markedDoneAt = at
          clearNotices(ref)
        }
        if (refs.some((r) => r.type === 'outside')) emit({ kind: 'outside' })
        if (refs.some((r) => r.type === 'run')) emit({ kind: 'sessions' })
      },
      layout: async () => clone({ groups: boardGroups, groupOf: Object.fromEntries(groupOf), pinned }),
      // Like main: at least two distinct session cards.
      group: async (cardKeys, label) => {
        if (!cardKeys.every(isSessionCardKey)) throw new Error('Invalid session card')
        if (new Set(cardKeys).size !== cardKeys.length || cardKeys.length < 2) throw new Error('A group needs at least two distinct cards')
        const g: BoardGroup = { id: nextId('group'), label: checkGroupLabel(label) }
        cardKeys.forEach(leaveGroup)
        boardGroups.push(g)
        for (const key of cardKeys) groupOf.set(key, g.id)
        settle()
        emit({ kind: 'board' })
        return clone(g)
      },
      join: async (cardKey, groupId) => {
        if (!isSessionCardKey(cardKey)) throw new Error('Only session cards join groups')
        boardGroup(groupId)
        if (groupOf.get(cardKey) === groupId) return
        if (sizeOf(groupId) >= GROUP_KEYS_MAX) throw new Error('That group is full')
        leaveGroup(cardKey)
        groupOf.set(cardKey, groupId)
        settle()
        emit({ kind: 'board' })
      },
      leave: async (cardKey) => {
        leaveGroup(cardKey)
        emit({ kind: 'board' })
      },
      rename: async (groupId, label) => {
        boardGroup(groupId).label = checkGroupLabel(label)
        emit({ kind: 'board' })
      },
      ungroup: async (groupId) => {
        boardGroup(groupId)
        dissolve(groupId)
        emit({ kind: 'board' })
      },
      // A new pin goes last; pinning twice or unpinning what is not pinned changes nothing. Like main, a group's pin
      // needs the group live (a dissolved one is gone here).
      pin: async (cardKey, on) => {
        if (!isPinnableKey(cardKey)) throw new Error(`Cannot pin ${cardKey}`)
        const card = parseCardKey(cardKey)
        if (on && card?.kind === 'group') boardGroup(card.groupId)
        if (on && groupOf.has(cardKey)) throw new Error('A card in a group is pinned through its group')
        if (on && !pinned.includes(cardKey)) pinned.push(cardKey)
        if (!on) pinned = pinned.filter((k) => k !== cardKey)
        emit({ kind: 'board' })
      },
      // Like main: both keys must be pinned; moving a tab before itself changes nothing.
      movePin: async (cardKey, beforeKey) => {
        for (const k of [cardKey, beforeKey]) if (k !== null && !pinned.includes(k)) throw new Error(`${k} is not pinned`)
        if (cardKey === beforeKey) return
        const rest = pinned.filter((k) => k !== cardKey)
        rest.splice(beforeKey === null ? rest.length : rest.indexOf(beforeKey), 0, cardKey)
        pinned = rest
        emit({ kind: 'board' })
      },
      // Like main: without force a cleanup that would lose work keeps everything; a removal happens once, and a seeded
      // removal answers as seeded (with why the branch stayed on its remote, when it says).
      cleanUpWorktree: async (row, force) => {
        const found = worktreeCleanup.get(row.id)
        if (!found || found.status === 'none') return { status: 'none' }
        if (found.status === 'kept' && !force) return clone(found)
        worktreeCleanup.delete(row.id)
        return found.status === 'removed' ? clone(found) : { status: 'removed', name: found.name, branch: found.branch }
      },
      worktreeOf: async (row) => {
        const own = [...outside, ...runs.map(runRow)].find((r) => r.kind === row.kind && r.id === row.id)
        return clone(seed.worktreeOf?.[row.id] ?? own?.worktree ?? null)
      },
    },
    sessions: {
      subagents: async (ref) => clone(FIXTURE_SUBAGENTS[ref.id] ?? []),
      subagentPage: async (ref, id) => clone(fixtureSubagentPage(ref.id, id)),
      clearNotices: async (ref) => clearNotices(ref),
      list: async (ids) =>
        clone(runs.filter((run) => !ids || ids.includes(run.id)).map(runRow)).sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt)),
      // Like main, accept Scratch or an absolute folder. The fixture has no disk.
      start: async (input) => {
        if (!input.text.trim() && !input.images?.length) throw new Error('Invalid message')
        if (input.folder !== SCRATCH && !input.folder.startsWith('/')) throw new Error(`No folder at ${input.folder}`)
        const { parent, images, delegation, ...rest } = input
        if (rest.folder === SCRATCH) rest.folder = '/tmp/orbit-fixture-' + crypto.randomUUID()
        if (parent?.fork) {
          const blocked = childDefaults(parent.ref).forkBlocked[input.provider]
          if (blocked) throw new Error(blocked)
        }
        // A fork on the parent's provider carries its history first, as the native forks do; across providers the
        // parent's context follows the prompt.
        const view = parent?.fork ? sessionThread(parent.ref) : null
        const items = view?.thread?.items ?? []
        const native = view !== null && view.provider === input.provider
        const context = view?.thread && !native ? sessionContextOf({ title: view.title, folder: view.folder, thread: view.thread }) : null
        const text = context ? `${input.text.trim()}\n\n${context}` : input.text.trim()
        const r = startBoardRun({ ...rest, text, images: saveAttachments(images) }, native ? items : [], null, parent?.ref.id)
        if (delegation) settings.set(delegationRunKey(r.id), delegation)
        return clone(r)
      },
      thread: async (ref) => sessionThread(ref),
      threadUpdate: (ref, base, options) => threadUpdates.read(ref, base, () => bridge.sessions.thread(ref, options)),
      childDefaults: async (ref) => clone(childDefaults(ref)),
      // The fixture has no disk: every folder is there.
      goneFolders: async () => [],
      // Like main, for the folders the fixture's disk-less check cannot refuse: only a run carries them.
      setExtraFolders: async (ref, folders) => {
        const r = ref.type === 'run' ? runs.find((x) => x.id === ref.id) : undefined
        if (!r) throw new Error('Extra folders can only be set on a session Orbit runs')
        r.extraFolders = [...folders]
        emit({ kind: 'thread', key: sessionKey(ref) })
        return [...folders]
      },
      // The fixture's records are its events, and every change it makes already broadcasts the thread.
      watch: async () => {},
      unwatch: async (ref) => threadUpdates.clear(ref),
      // The fixture has no disk to run commands on.
      shell: async () => {
        throw new Error('The fixture runs no shell commands')
      },
      activity: async () => [],
      mcpProgress: async () => null,
      previews: async () => [],
      openPreview: async () => {},
      dismissCheck: async () => {},
      stopShell: async () => {},
      warmShell: async () => {},
      retryHeld: async () => {},
      dismissHeld: async () => {},
      reply: async (ref, text, images) => {
        if (ref.type === 'run') {
          await bridge.runs.continue(ref.id, text, images)
          return ref
        }
        const view = sessionThread(ref)
        if (view.reply.mode === 'blocked') throw new Error(view.reply.message ?? 'Orbit cannot reply to this session now')
        if (view.reply.mode === 'hold') {
          heldReplies.set(ref.id, holdReply(heldReplies.get(ref.id), { text, images: saveAttachments(images) }))
          emit({ kind: 'thread', key: sessionKey(ref) })
          return ref
        }
        const o = outside.find((x) => x.id === ref.id)!
        const history = view.thread?.items ?? []
        const base = {
          provider: o.provider,
          model: DEFAULT_MODEL[o.provider].model,
          effort: defaultEffort(DEFAULT_MODEL[o.provider].model),
          fast: false,
          folder: absolute(o.folder ?? '~'),
          permissionProfile: 'auto' as const,
          text,
          images: saveAttachments(images),
        }
        // A desktop session open in Claude takes the reply there and keeps its card; any other continues in place,
        // filed as a run, so its card becomes the run's.
        if (view.reply.message) {
          const t = threads.get(o.id) ?? { items: [] }
          t.items.push({ kind: 'user', id: `${o.id}-r${t.items.length}`, text, at: new Date().toISOString(), ...threadAttachments(base.images) })
          threads.set(o.id, t)
          emit({ kind: 'thread', key: sessionKey(ref) })
          return ref
        }
        // Like main, the run carries the session's native ref, so its card key, group and pin stay as they were.
        const card = parseCardKey(o.cardKey)
        if (card?.kind !== 'session') throw new Error(`Outside session ${o.id} has no native ref`)
        // A side session stays under the session that started it, as main keeps its parent ref.
        const r = startBoardRun({ ...base, nativeRef: card.nativeRef }, history, {
          startedIn: startedInOf(o),
          driven: true,
          lastTurn: o.lastTurn,
          recordActivityAt: o.recordActivityAt,
          sessionStartedAt: null,
          processRunning: o.processRunning,
          jobs: [],
        }, o.parentId ?? undefined)
        r.title = (o.title ?? o.firstMessage).slice(0, 60)
        outside.splice(outside.indexOf(o), 1)
        emit({ kind: 'outside' })
        return { type: 'run', id: r.id }
      },
      // Like main: the name shows at once. The fixture has no app to push to, so it says only what main would, with
      // main's why: a provider whose app takes no renames from Orbit (Gemini, the dot), or a Claude session with no
      // desktop app copy (any run, or a terminal session), keeps the name in Orbit.
      rename: async (ref, title) => {
        const name = checkSessionTitle(title)
        const reach = (provider: Provider, inDesktop: boolean): RenameReach => {
          const why = PROVIDER_TRAITS[provider].renameStaysInOrbit
          if (why) return { orbitOnly: true, why }
          return provider === 'claude' && !inDesktop ? { orbitOnly: true, why: 'this session is not in Claude desktop' } : { orbitOnly: false }
        }
        if (ref.type === 'run') {
          const r = run(ref.id)
          r.sessionTitle = name
          runChanged(r)
          return reach(r.provider, false)
        }
        const o = outside.find((x) => x.id === ref.id)
        if (!o) throw new Error(`Unknown session ${ref.id}`)
        o.title = name
        emit({ kind: 'outside' })
        emit({ kind: 'thread', key: sessionKey(ref) })
        return reach(o.provider, o.opensIn === 'claude')
      },
      setDone: async (runId, done) => {
        run(runId)
        if (done) {
          clearNotices({ type: 'run', id: runId })
          runsDone.set(runId, new Date().toISOString())
        } else runsDone.delete(runId)
        emit({ kind: 'sessions' })
      },
      folders: async () =>
        [...new Set([...runs].sort((a, b) => (b.lastEventAt ?? b.startedAt).localeCompare(a.lastEventAt ?? a.startedAt)).map((r) => absolute(r.folder)))].slice(0, 12),
      chooseFolder: async () => `${HOME}/work/new-project`,
      // The wrong-folder check finds nothing in the fixture unless a message names another fixture folder.
      checkFolder: async (folder, text) => {
        const said = new Set(text.toLowerCase().split(/[^a-z0-9-]+/))
        return [...new Set(runs.map((r) => absolute(r.folder)))].find((f) => f !== folder && said.has(f.split('/').pop()!.toLowerCase())) ?? null
      },
    },
    // A plain browser has no orbit-attachment: protocol, so the fixture hands back the saved data URL itself.
    attachments: {
      url: (path) => imageFiles.get(path) ?? '',
    },
    terminals: fixtureTerminals(emit),
    onChange(cb) {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    // The fixture has no launch to wait for.
    launched: async () => {},
    // The fixture has no orbit:// links.
    pendingNavigate: async () => null,
    onNavigate: () => () => {},
  }
  return bridge
}

/** A Linear ticket a sample session created. */
const linearTicket = (id: string, title: string, statusType: TicketStateType, status: string, description: string | null): LinearTicket => ({
  id,
  title,
  description,
  url: `https://linear.app/example-workspace/issue/${id}`,
  status,
  statusType,
  updatedAt: null,
})

/**
 * The agent states the fixture preview can open on (`?agents=<name>`): setup asking between Claude and Codex, setup
 * with nothing installed, only Claude installed and chosen (its Show locked on in Settings > Providers), a first run with
 * only Claude installed (setup asks anyway), and a machine whose ChatGPT app was removed after housekeeping and Tasks
 * were set to it.
 */
const AGENT_PREVIEWS: Record<string, { agents: DetectedAgents; settings: Record<string, string> }> = {
  choose: { agents: { claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' }, settings: {} },
  none: { agents: everyAgent('missing'), settings: {} },
  one: { agents: { claude: 'installed', codex: 'missing', gemini: 'missing', copilot: 'missing' }, settings: { [AGENT_PREFERRED_KEY]: 'claude' } },
  // A first run with only Claude installed: setup asks anyway, offering Install for the others.
  first: { agents: { claude: 'installed', codex: 'missing', gemini: 'missing', copilot: 'missing' }, settings: {} },
  stale: {
    agents: { claude: 'installed', codex: 'missing', gemini: 'installed', copilot: 'missing' },
    settings: { [AGENT_PREFERRED_KEY]: 'claude', [HOUSEKEEPING_KEY]: 'codex', [FOR_YOU_PROVIDER_KEY]: 'codex' },
  },
}

/**
 * The phone states the fixture preview can open on (`?phone=<name>`), each with Claude's and Codex's remote control
 * turned on: Claude on with Codex held by the ChatGPT app (in-use), Codex connected with no phone paired yet (pair),
 * and neither able to (unavailable).
 */
const PHONE_PREVIEWS: Record<string, Pick<FixtureSeed, 'remoteControl' | 'remoteControlDevices'>> = {
  'in-use': { remoteControl: { claude: { state: 'on' }, codex: { state: 'in-use' } }, remoteControlDevices: { paired: 1 } },
  pair: { remoteControl: { claude: { state: 'on' }, codex: { state: 'connected' } }, remoteControlDevices: { paired: 0 } },
  unavailable: {
    remoteControl: {
      claude: { state: 'unavailable', reason: 'This account cannot use Remote Control: it needs a Claude subscription, not an API key.' },
      codex: { state: 'error', reason: 'The Codex server stopped before it connected.' },
    },
    remoteControlDevices: null,
  },
}

/** The seed with a phone preview's states and both providers' remote control on; unchanged for an unknown name. */
export function withPhonePreview(seed: FixtureSeed, name: string | null): FixtureSeed {
  const preview = name ? PHONE_PREVIEWS[name] : undefined
  if (!preview) return seed
  const on = Object.fromEntries(REMOTE_CONTROL_PROVIDERS.map((p) => [REMOTE_CONTROL_KEYS[p], 'on']))
  return { ...seed, ...preview, settings: { ...seed.settings, ...on } }
}

/** The ChatGPT dot's states for the fixture preview (`?dot=`): found, failed, none on the account, or still looking. */
export const DOT_PREVIEWS: Record<string, DotStatus> = {
  ready: { state: 'ready', name: 'Pip', roomId: 'room-pip', live: true },
  polling: { state: 'ready', name: 'Pip', roomId: 'room-pip', live: false },
  error: { state: 'error', name: 'Pip', error: "Could not find your dot: tbo/primary: ChatGPT didn't answer (HTTP 503)" },
  none: { state: 'none' },
  looking: { state: 'looking' },
}

/** The dot's one Orbit run in the fixture preview. */
export const DOT_RUN_ID = 'dot-pip'

/**
 * How the found dot's preview shows it: waiting on a confirmation Approve answers, the same once it changed under an
 * answer (its card says so), one answered in ChatGPT, or at work on a task.
 */
type DotRunPreview = 'confirm' | 'changed' | 'asks' | 'tasks' | 'notsent'

/** The local Codex thread the dot's task runs as, in the `tasks` preview: folded under the dot's card. */
export const DOT_TASK_ID = 'dot-task-upload'

/**
 * The dot found (a ready preview) as Orbit shows it: its one run, named after it and pinned, whose thread is its room (a
 * file Chad sent, markdown and a file from the dot), and its Agents entry. `confirm`: waiting on a confirmation a plain
 * Approve answers; `asks`: one that asks for more and is answered in ChatGPT; `tasks`: no confirmation, a task it
 * delegated running (a job on its card, a line in its thread, and the local Codex thread it runs as, folded under it).
 */
function dotRun(seed: FixtureSeed, dot: DotStatus, now: number, preview: DotRunPreview): FixtureSeed {
  const asks = preview === 'asks'
  const tasks = preview === 'tasks'
  const notSent = preview === 'notsent'
  const ago = (min: number) => new Date(now - min * 60_000).toISOString()
  const name = dotDisplayName(dot)
  const roomId = dot.state === 'ready' ? dot.roomId : 'room-dot'
  const run: Run = {
    id: DOT_RUN_ID,
    provider: 'dot',
    model: DOT_MODEL,
    effort: null,
    fast: false,
    permissionProfile: 'auto',
    folder: '~/Library/Application Support/Orbit/Data/scratch/dot',
    extraFolders: [],
    extraFoldersSet: false,
    nativeRef: roomId,
    origin: 'orbit',
    status: 'idle',
    error: null,
    startedAt: ago(60 * 24 * 3),
    lastEventAt: ago(2),
    endedAt: null,
    hasOutput: true,
    outputSeenAt: null,
    title: name,
    generatedTitle: null,
    sessionTitle: null,
    sessionSync: null,
    waitsOnYou: false,
    outside: null,
  }
  const room: ThreadItem[] = [
    { kind: 'user', id: 'dot-m1', text: 'Here is the offsite agenda. Can you pull out what still needs a venue booking?', at: ago(30), files: ['Offsite agenda.pdf'] },
    {
      kind: 'assistant',
      id: 'dot-m2',
      text: 'Two sessions still need a room:\n\n- **Thursday 2 pm**, the roadmap review (12 people)\n- **Friday 9 am**, the customer panel (20 people)\n\nThe Harbor Room fits both. I drafted the booking request below.',
      at: ago(28),
      files: ['Venue booking request.docx'],
    },
    { kind: 'user', id: 'dot-m3', text: 'Book the Harbor Room for both, and tell Morgan.', at: ago(4) },
    tasks
      ? { kind: 'assistant', id: 'dot-m4', text: 'Booked, and Morgan knows. I also started on the flaky upload test you mentioned.', at: ago(3) }
      : { kind: 'assistant', id: 'dot-m4', text: 'Ready to send the booking. I need your go first.', at: ago(2) },
    ...(tasks ? [{ kind: 'assistant' as const, id: 'dot-m5', text: 'Started a task: Fix the flaky upload test (running)', at: ago(2) }] : []),
  ]
  const taskJob: BackgroundJob = {
    id: DOT_TASK_ID,
    kind: 'agent',
    name: 'Fix the flaky upload test',
    startedAt: ago(2),
    activity: { tool: null, text: 'Running', at: ago(0.2) },
  }
  // The task runs on this Mac as a Codex thread, which folds under the dot's card.
  const localTask: OutsideRow = {
    id: 'o-dot-task',
    kind: 'outside',
    provider: 'codex',
    title: 'Fix the flaky upload test',
    sync: null,
    firstMessage: 'Fix the flaky upload test',
    folder: '~/work/orbit',
    extraFolders: [],
    lastActivityAt: ago(1),
    lastTurn: 'in_progress',
    recordActivityAt: ago(0.5),
    processRunning: true,
    opensIn: 'codex',
    resumeCommand: null,
    needsYou: false,
    seenAt: null,
    markedDoneAt: null,
    parentId: DOT_RUN_ID,
    cardKey: `codex:${DOT_TASK_ID}`,
  }
  const latest: AgentRun = tasks ? { id: 'latest', at: ago(2), result: 'running', opens: false } : { id: 'latest', at: ago(2), result: 'needs-you', opens: false }
  const entry: StandingAgent = {
    key: `dot:${roomId}`,
    provider: 'dot',
    source: 'dot',
    name,
    schedule: null,
    enabled: null,
    state: tasks ? 'running' : 'needs-you',
    lastRun: latest,
    nextRunAt: null,
    runs: [latest],
    opens: true,
    session: { type: 'run', id: DOT_RUN_ID },
    freshness: { kind: 'live' },
  }
  const confirm: PendingRequest = {
    id: 'pend-dot',
    runId: DOT_RUN_ID,
    providerRequestId: 'dot-m4',
    kind: 'approval',
    state: 'open',
    prompt: {
      dot: {
        title: 'Send an email',
        message: 'Book the Harbor Room for Thursday 2 pm and Friday 9 am, and let Morgan know.',
        details: [
          { label: 'To', value: 'events@harborhotel.example' },
          { label: 'Cc', value: 'morgan@example.com' },
          { label: 'Subject', value: 'Harbor Room booking, Thursday and Friday' },
        ],
        fingerprint: preview === 'changed' ? 'fp-2' : 'fp-1',
        ...(asks ? {} : { acceptContent: { approved: true } }),
        ...(preview === 'changed' ? { changed: true } : {}),
      },
    },
  }
  const board = seed.board ?? { groups: [], groupOf: {}, pinned: [] }
  return {
    ...seed,
    runs: [...(seed.runs ?? []), run],
    runThreads: { ...seed.runThreads, [DOT_RUN_ID]: room },
    pending: tasks || notSent ? (seed.pending ?? []) : [...(seed.pending ?? []), confirm],
    // A reply whose post failed: recorded, then marked not sent; the room (the thread) never got it.
    ...(notSent
      ? {
          events: [
            ...(seed.events ?? []),
            { runId: DOT_RUN_ID, seq: 1, at: ago(1), event: { type: 'message', role: 'user', text: 'Also ask them for a projector in both rooms.', final: true } },
            { runId: DOT_RUN_ID, seq: 2, at: ago(1), event: { type: 'delivery.uncertain', text: 'Also ask them for a projector in both rooms.', messageSeq: 1 } },
          ] satisfies RunEvent[],
        }
      : {}),
    ...(tasks ? { runJobs: { ...seed.runJobs, [DOT_RUN_ID]: [taskJob] }, outside: [...(seed.outside ?? []), localTask] } : {}),
    standing: { agents: [entry, ...(seed.standing?.agents ?? [])], problems: seed.standing?.problems ?? [] },
    board: { ...board, pinned: [...board.pinned, sessionCardKey('dot', roomId, DOT_RUN_ID)] },
  }
}

/**
 * The previews of the found dot beyond DOT_PREVIEWS' `ready`: `changed` (the confirmation replaced under an answer),
 * `asks` (a confirmation that asks for more), `tasks` (a task running).
 */
const DOT_RUN_PREVIEWS: Record<string, DotRunPreview> = { ready: 'confirm', polling: 'confirm', changed: 'changed', asks: 'asks', tasks: 'tasks', notsent: 'notsent' }

/**
 * The seed with the dot in a preview's state (DOT_PREVIEWS, or `asks` and `tasks`: ready), and, while it is found, its
 * run (dotRun); unchanged for an unknown name.
 */
export function withDotPreview(seed: FixtureSeed, name: string | null, now = Date.now()): FixtureSeed {
  const dot = name ? (DOT_PREVIEWS[name] ?? (name in DOT_RUN_PREVIEWS ? DOT_PREVIEWS['ready'] : undefined)) : undefined
  if (!dot || !name) return seed
  return dot.state === 'ready' ? dotRun({ ...seed, dot }, dot, now, DOT_RUN_PREVIEWS[name] ?? 'confirm') : { ...seed, dot }
}

/** The OpenRouter run `?openrouter=key` adds: a Codex session on Auto Code, billed by OpenRouter. */
export const OPENROUTER_PREVIEW_RUN = 'fixture-openrouter'

/**
 * OpenRouter's previews over the sample (`?openrouter=` in the fixture preview). `key`: a key saved in the Keychain with
 * its spend read (a $50 limit), and a Codex session on OpenRouter Auto Code on the board, its cost billed by OpenRouter.
 * `shell`: the key from the shell's OPENROUTER_API_KEY, spend not read. Unchanged for any other name.
 */
export function withOpenRouterPreview(seed: FixtureSeed, name: string | null, now = Date.now()): FixtureSeed {
  if (name === 'shell') return { ...seed, openrouter: { source: 'shell', usage: null, error: null } }
  if (name !== 'key') return seed
  const ago = (min: number) => new Date(now - min * 60_000).toISOString()
  const id = OPENROUTER_PREVIEW_RUN
  const run: Run = {
    id, provider: 'codex', model: 'openrouter/auto-code', effort: null, fast: false, permissionProfile: 'auto', folder: '~/work/orbit',
    extraFolders: [], extraFoldersSet: false, nativeRef: `native-${id}`, origin: 'orbit', status: 'idle', error: null, startedAt: ago(40),
    lastEventAt: ago(8), endedAt: null, hasOutput: true, outputSeenAt: null, title: 'Tidy the release notes script', generatedTitle: null,
    sessionTitle: null, sessionSync: null, waitsOnYou: false, outside: null,
  }
  const ev = (seq: number, minAgo: number, event: NormalizedEvent): RunEvent => ({ runId: id, seq, at: ago(minAgo), event })
  return {
    ...seed,
    openrouter: { source: 'keychain', usage: { label: 'Orbit', total: 12.4, daily: 0.93, weekly: 5.87, monthly: 12.4, limit: 50, remaining: 37.6 }, error: null },
    runs: [...(seed.runs ?? []), run],
    events: [
      ...(seed.events ?? []),
      ev(1, 40, { type: 'message', role: 'user', text: 'Tidy the release notes script: one function per section, and keep the output the same.', final: true }),
      ev(2, 8, { type: 'message', role: 'assistant', text: 'Split it into three functions and checked the notes for the last two releases: identical output.', final: true }),
    ],
    runCosts: { ...seed.runCosts, [id]: { usd: 0, unpriced: [], partial: false, billedBy: ['OpenRouter'] } },
  }
}

/** The seed with a preview's agents and settings in place of its own preferred agent; unchanged for an unknown name. */
export function withAgentPreview(seed: FixtureSeed, name: string | null, now = Date.now()): FixtureSeed {
  if (name === 'tickets') return withAgentTickets(seed, now)
  const preview = name ? AGENT_PREVIEWS[name] : undefined
  if (!preview) return seed
  const { [AGENT_PREFERRED_KEY]: _preferred, ...settings } = seed.settings ?? {}
  return { ...seed, agents: preview.agents, settings: { ...settings, ...preview.settings } }
}

function readonlyAgents(data: DraftList): PortableBridge {
  const unavailable = async () => { throw new Error('Agent editing is unavailable in this preview') }
  return {
    list: async ids => clone(ids ? {
      ...data,
      drafts: data.drafts.filter(draft => ids.includes(draft.id)),
      portfolio: Object.fromEntries(Object.entries(data.portfolio ?? {}).filter(([id]) => ids.includes(id))),
    } : data),
    history: async id => clone(data.drafts.filter(draft => draft.id === id)),
    save: unavailable, archive: unavailable, generate: unavailable, preview: unavailable,
    exportFile: unavailable, importFile: unavailable, openHost: unavailable,
  }
}

/** Agents Overview with tickets on a current managed session, a previous session, and an outside session. */
function withAgentTickets(seed: FixtureSeed, now: number): FixtureSeed {
  const at = new Date(now).toISOString()
  const id = 'maintenance'
  const history = ['l2', 'd2'].map((runId, i) => ({
    id: runId, runId, at: now - i * 60_000, trigger: 'scheduled' as const, outcome: 'completed' as const,
    sessionLink: null, activeMs: 100_000, costUsd: 0.05,
  }))
  const lastRun: AgentRun = { id: 'fixture-o8', at, result: 'ok', opens: true }
  const external: StandingAgent = {
    key: 'codex-app:reconcile', name: 'Billing reconciliation', provider: 'codex', source: 'codex-app',
    state: 'done', schedule: '30 6 * * 1-5', enabled: true, nextRunAt: null, lastRun, runs: [lastRun],
    opens: true, freshness: { kind: 'live' },
  }
  return {
    ...seed,
    settings: { ...seed.settings, 'ui.selected': 'agents' },
    standing: { agents: [external, ...(seed.standing?.agents ?? [])], problems: seed.standing?.problems ?? [] },
    outside: seed.outside?.map(row => row.id === 'o8' ? { ...row, lastTurn: 'completed', processRunning: false, step: undefined } : row),
    runTickets: {
      ...seed.runTickets,
      l2: [linearTicket('DEMO-41', 'Check dark mode contrast', 'started', 'In Progress', null)],
      d2: [linearTicket('DEMO-42', 'Verify the velocity chart totals', 'completed', 'Done', null)],
    },
    agentDrafts: {
      drafts: [{ id, updatedAt: at, revision: 1, definition: { schemaVersion: 2, name: 'Product maintenance', instructions: 'Check recent product fixes.' } }],
      localSchedules: { [id]: null },
      portfolio: { [id]: { folder: '~/work/docs-site', provider: 'codex', history } },
      model: null, problems: [],
    },
  }
}

/**
 * The Tasks tab's previews over the sample (`?tasks=` in the fixture preview), kept out of sampleSeed, whose tests pin
 * its two todos.
 *
 * `groups`: task groups in every state. "Retry and release" sent (two of its tasks went to sessions gathered in a live
 * Home group, one waits with Needs detail), "iOS checks" with a Manual task and one Only you, and "Docs cleanup" with one
 * Not needed and one not screened yet; beside the sample's Due and Open tasks, one more Manual task in no group.
 *
 * `kinds`: tasks of every kind. The Agent backlog with three tasks (two from one session, one Manual), Checks under two
 * sessions and one check with no session.
 */
export function withTasksPreview(seed: FixtureSeed, name: string | null, now = Date.now()): FixtureSeed {
  if (name !== 'groups' && name !== 'kinds') return seed
  const ago = (min: number) => new Date(now - min * 60_000).toISOString()
  const source = (nativeRef: string, title: string): Todo['source'] => ({ provider: 'claude', nativeRef, title, runId: null, opens: true })
  const task = (id: string, text: string, over: Partial<Todo>): Todo => ({
    id, text, dueOn: null, origin: 'session', source: null, state: 'open', kind: 'yours', createdBy: 'for_you', createdAt: ago(240),
    closedAt: null, closedBy: null, closeWhy: null, lastEvent: null, groupId: null, sent: null, screen: null, ...over,
  })
  const manual = { origin: 'manual' as const, createdBy: 'chad' as const }
  if (name === 'kinds') {
    const made = (kind: Todo['kind'], min: number): Partial<Todo> => ({ kind, createdAt: ago(min) })
    const retry = source('fixture-retry', 'Retry logic for the pricing sync')
    const seats = source('fixture-seats', 'Reconcile the seat counts against billing')
    const children = source('fixture-children', 'Orbit: child sessions')
    return {
      ...seed,
      todos: [
        ...(seed.todos ?? []),
        task('k1', 'Add retry with backoff to the pricing sync client', { ...made('agent', 200), source: retry }),
        task('k2', 'Cover the 429 path in the sync client tests', { ...made('agent', 190), source: retry }),
        task('k3', 'Rename the webhook handler files to match the new names', { ...made('agent', 400), ...manual }),
        task('k4', 'After the release, check the seat counts in the November workbook', { ...made('check', 120), source: seats }),
        task('k5', 'Confirm the December reconcile run matches billing', { ...made('check', 110), source: seats }),
        task('k6', 'Check that a side session nests under its parent card', { ...made('check', 300), source: children }),
        task('k7', 'Look at the push copy on an iPhone after the update', { ...made('check', 500), ...manual }),
        task('k8', 'Check the widget after the release', {
          ...made('check', 3000), source: children, state: 'dismissed', closedAt: ago(60), closedBy: 'for_you', closeWhy: 'stale',
        }),
      ],
    }
  }
  const screen = (id: string, verdict: TaskScreen['verdict'], reason: string, rewrite: string | null = null): TaskScreen => ({ id, verdict, reason, rewrite, at: ago(90) })
  const sentRun = (id: string, title: string, generatedTitle: string): Run => ({
    id, provider: 'claude', model: DEFAULT_MODEL.claude.model, effort: defaultEffort(DEFAULT_MODEL.claude.model), fast: false,
    permissionProfile: 'auto', folder: '~/work/orbit', extraFolders: [], extraFoldersSet: false, nativeRef: `native-${id}`, origin: 'orbit', status: 'idle', error: null, startedAt: ago(45), lastEventAt: ago(12),
    endedAt: null, hasOutput: true, outputSeenAt: null, title, generatedTitle, sessionTitle: null, sessionSync: null,
    waitsOnYou: false, outside: null,
  })
  const runs = [
    sentRun('ts1', 'Separate PR for the retry logic', 'Retry logic split into its own PR'),
    sentRun('ts2', 'Retry the pricing sync on a 429', 'Pricing sync backs off on 429'),
  ]
  const group = (id: string, name: string, createdBy: TaskGroup['createdBy'], over: Partial<SeedTaskGroup> = {}): SeedTaskGroup => ({
    id, name, folder: null, extraFolders: null, createdBy, createdAt: ago(300), boardGroupId: null, ...over,
  })
  const board = seed.board ?? { groups: [], groupOf: {}, pinned: [] }
  return {
    ...seed,
    runs: [...(seed.runs ?? []), ...runs],
    board: {
      ...board,
      groups: [...board.groups, { id: 'group-release', label: 'Retry and release' }],
      groupOf: { ...board.groupOf, ...Object.fromEntries(runs.map((r) => [sessionCardKey(r.provider, r.nativeRef, r.id), 'group-release'])) },
    },
    taskGroups: [
      group('tg-release', 'Retry and release', 'housekeeping', { folder: '/Users/you/work/orbit', boardGroupId: 'group-release' }),
      group('tg-ios', 'iOS checks', 'chad'),
      group('tg-docs', 'Docs cleanup', 'housekeeping'),
    ],
    todos: [
      ...(seed.todos ?? []),
      task('g1', 'Separate PR for the retry logic', {
        groupId: 'tg-release', source: source('fixture-retry', 'Retry logic for the pricing sync'),
        screen: screen('sc1', 'ready', 'The retry code and its tests are in the pricing sync folder.'), sent: { runId: 'ts1', at: ago(45), failed: false },
      }),
      task('g2', 'Retry the pricing sync on a 429', {
        groupId: 'tg-release', source: source('fixture-retry', 'Retry logic for the pricing sync'),
        screen: screen('sc2', 'ready', 'Clear and self-contained: one handler in the sync client.'), sent: { runId: 'ts2', at: ago(45), failed: false },
      }),
      task('g3', 'Tidy the bakeoff output', {
        groupId: 'tg-release', source: source('fixture-bakeoff', 'Bakeoff across the three models'),
        screen: screen('sc3', 'needs_detail', 'It does not say which output or what tidy means.', 'Sort the bakeoff summary table by score in scripts/bakeoff.mjs'),
      }),
      task('g4', 'Check the push copy on an iPhone', { ...manual, groupId: 'tg-ios' }),
      task('g5', 'Confirm the widget renders on iOS 26', {
        groupId: 'tg-ios', source: source('fixture-widget', 'Home screen widget'),
        screen: screen('sc5', 'human_only', 'It needs a device check only you can do.'),
      }),
      task('g6', 'Check the flaky watcher test', {
        groupId: 'tg-docs', source: source('fixture-watcher', 'Watcher test timing'),
        screen: screen('sc6', 'not_needed', 'The source turn shows it fixed in DEMO-16.'),
      }),
      task('g7', 'Remove the old setup section from the README', { groupId: 'tg-docs', source: source('fixture-docs', 'Docs pass after the setup rewrite') }),
      task('g8', 'Ask Morgan about the docs queue', { ...manual, groupId: 'tg-docs' }),
      task('g9', 'Book the security review for the release', { ...manual, createdAt: ago(30) }),
    ],
  }
}

/**
 * An agent handoff loop over the sample (`?handoff=loop` in the fixture preview), for the website: a Claude session that
 * wrote a proposal, had a Codex side session build it through Orbit's session tools (start_side_session, then
 * send_to_session with its review), and folds that side session under its card. Kept out of sampleSeed so the board's
 * other shots stay as they are.
 */
export function withHandoffPreview(seed: FixtureSeed, name: string | null, now = Date.now()): FixtureSeed {
  if (name !== 'loop') return seed
  const ago = (min: number) => new Date(now - min * 60_000).toISOString()
  const row = (id: string, provider: 'claude' | 'codex', title: string, line: string, min: number, parentId: string | null): OutsideRow => ({
    id, kind: 'outside', provider, title, sync: null, firstMessage: line, folder: '~/work/launch-site', extraFolders: [], lastActivityAt: ago(min),
    lastTurn: 'completed', recordActivityAt: ago(min), processRunning: null, opensIn: provider, resumeCommand: resumeCommand({ provider }, id),
    needsYou: false, seenAt: null, markedDoneAt: null, parentId, cardKey: sessionCardKey(provider, `fixture-${id}`),
  })
  const tool = (name: string, summary = '') => ({ name, summary })
  const brief = 'Build the pricing page in site/pricing.html from docs/pricing-proposal.md.'
  return {
    ...seed,
    outside: [
      ...(seed.outside ?? []),
      row('h1', 'claude', 'Pricing page: proposal to site', 'Write a proposal for the new pricing page, have Codex build it, then review it until it matches', 1, null),
      row('h2', 'codex', 'Pricing page: Codex build', brief, 2, 'h1'),
    ],
    threads: {
      ...seed.threads,
      h1: {
        items: [
          { kind: 'user', id: 'h1-1', text: 'Write a proposal for the new pricing page, have Codex build it, then review it and send fixes until it matches.', at: ago(31) },
          { kind: 'tools', id: 'h1-2', calls: [tool('Write', 'docs/pricing-proposal.md')] },
          { kind: 'assistant', id: 'h1-3', text: 'The proposal is in `docs/pricing-proposal.md`. Handing it to Codex.', at: ago(27) },
          { kind: 'tools', id: 'h1-4', calls: [tool('mcp__orbit__start_side_session')] },
          { kind: 'assistant', id: 'h1-5', text: 'Codex: "Built `site/pricing.html`, and the build passes." In review, the annual switch skips the Team price. Sending that back.', at: ago(9) },
          { kind: 'tools', id: 'h1-6', calls: [tool('mcp__orbit__send_to_session')] },
          { kind: 'assistant', id: 'h1-7', text: 'Codex: "Fixed: the switch updates every tier." The page now matches the proposal.', at: ago(1) },
        ],
      },
      h2: {
        items: [
          { kind: 'user', id: 'h2-1', text: brief, at: ago(26) },
          { kind: 'tools', id: 'h2-2', calls: [tool('shell', 'cat docs/pricing-proposal.md'), tool('apply_patch', 'site/pricing.html'), tool('shell', 'pnpm build')] },
          { kind: 'assistant', id: 'h2-3', text: 'Built `site/pricing.html`, and the build passes.', at: ago(12) },
          { kind: 'user', id: 'h2-4', text: 'The annual switch leaves the Team price unchanged. Fix it so the switch updates every tier.', at: ago(9) },
          { kind: 'tools', id: 'h2-5', calls: [tool('apply_patch', 'site/pricing.html'), tool('shell', 'pnpm build')] },
          { kind: 'assistant', id: 'h2-6', text: 'Fixed: the switch updates every tier.', at: ago(2) },
        ],
      },
    },
  }
}

/**
 * Shifts in every state, for the Shifts tab, Home's cards, Running now and the thread strip (the preview adds them unless
 * `?shifts=none`): three items waiting in Night shift (one added from a Claude thread), two in a group of the user's and
 * one Queued; an Audit log run going now; last night's Night shift, back with one waiting on the user, a failed check
 * and two done; and an older Release prep run with one item that never started. Its sessions are ordinary runs, each in
 * its item's worktree.
 */
export function withShiftsPreview(seed: FixtureSeed, name: string | null, now = Date.now()): FixtureSeed {
  if (name === 'none') return seed
  const ago = (min: number) => new Date(now - min * 60_000).toISOString()
  const ledger = '/Users/you/work/ledger'
  const site = '/Users/you/work/site'
  const work = '/Users/you/Library/Application Support/Orbit/Data/shifts/work'
  const run = (id: string, provider: Run['provider'], title: string, extra: Partial<Run>): Run => ({
    id,
    provider,
    model: DEFAULT_MODEL[provider].model,
    effort: defaultEffort(DEFAULT_MODEL[provider].model),
    fast: false,
    permissionProfile: 'auto',
    folder: ledger,
    extraFolders: [],
    extraFoldersSet: false,
    nativeRef: `native-${id}`,
    origin: 'orbit',
    status: 'idle',
    error: null,
    startedAt: ago(60),
    lastEventAt: ago(30),
    endedAt: null,
    hasOutput: true,
    outputSeenAt: null,
    title,
    generatedTitle: null,
    sessionTitle: null,
    sessionSync: null,
    waitsOnYou: false,
    outside: null,
    ...extra,
  })
  /** An item's session: an ordinary Claude run in the item's worktree. */
  const worker = (id: string, itemId: string, title: string, minAgo: number, extra: Partial<Run> = {}): Run =>
    run(id, 'claude', title, { folder: `${work}/${itemId}`, startedAt: ago(minAgo), lastEventAt: ago(minAgo - 40), outputSeenAt: null, ...extra })
  const ev = (runId: string, seq: number, minAgo: number, event: NormalizedEvent): RunEvent => ({ runId, seq, at: ago(minAgo), event })
  const say = (role: 'user' | 'assistant', text: string): NormalizedEvent => ({ type: 'message', role, text, final: true })
  const waiting = (id: string, task: string, groupId: string | null, folder: string, over: Partial<FixtureShiftItem> = {}): FixtureShiftItem => ({
    id,
    task,
    folder,
    model: null,
    effort: null,
    check: '',
    groupId,
    sourceRunId: null,
    ...over,
  })
  type RunItem = FixtureShiftRun['items'][number]
  const item = (id: string, task: string, phase: RunItem['phase'], over: Partial<RunItem>): RunItem => ({
    id,
    task,
    folder: ledger,
    model: null,
    effort: null,
    sourceRunId: null,
    phase,
    phaseDetail: null,
    runId: null,
    check: null,
    changes: null,
    summary: null,
    ...over,
  })
  const exportCheck = 'pnpm vitest run tests/export'
  const lastNight: FixtureShiftRun = {
    id: 'run-night-1',
    name: 'Night shift',
    kind: 'night',
    startedAt: ago(60 * 14),
    finishedAt: ago(60 * 11),
    stopped: false,
    items: [
      item('item-archived', 'Keep archived rows in the CSV export, marked by a status column', 'needs_you', {
        runId: 'sh-w1',
        sourceRunId: 'sh-src',
        phaseDetail: 'Asks how archived rows count toward the totals',
        summary: 'Archived rows have no invoice total. Should they export with an empty total, or the total they had before they were archived?',
      }),
      item('item-query', 'Speed up the export query for large ledgers', 'check_failed', {
        runId: 'sh-w2',
        check: { command: exportCheck, result: 'failed', detail: '2 tests failed in tests/export/totals.test.ts' },
        changes: { files: 2, added: 41, removed: 12 },
        summary: 'Replaced the per-row lookups with one joined query. The totals test still fails after one repair: the totals now count archived rows.',
      }),
      item('item-stream', 'Stream the CSV export instead of building it in memory', 'done', {
        runId: 'sh-w3',
        check: { command: exportCheck, result: 'passed', detail: '43 tests passed' },
        changes: { files: 3, added: 118, removed: 64 },
        summary: 'The export now writes rows as it reads them, so a 200k-row ledger no longer holds the whole file in memory. Added a test that streams 50k rows.',
      }),
      item('item-pricing', 'Fix the annual switch on the pricing page', 'done', {
        runId: 'sh-w4',
        folder: site,
        changes: { files: 1, added: 9, removed: 4 },
        summary: 'The annual switch now updates every tier, Team included.',
      }),
    ],
  }
  const releasePrep: FixtureShiftRun = {
    id: 'run-release-1',
    name: 'Release prep',
    kind: 'custom',
    startedAt: ago(60 * 50),
    finishedAt: ago(60 * 48),
    stopped: false,
    items: [
      item('item-notes', 'Draft the release notes from this week’s merges', 'done', {
        runId: 'sh-w5',
        folder: site,
        changes: { files: 1, added: 22, removed: 0 },
        summary: 'Drafted the notes in docs/releases/next.md, grouped by what people can now do.',
      }),
      item('item-press', 'Update the press kit screenshots', 'not_started', {
        folder: '/Users/you/Documents/press-kit',
        phaseDetail: 'Waiting for macOS to let Orbit into its folder: open a session there once while you are here',
      }),
    ],
  }
  const audit: FixtureShiftRun = {
    id: 'run-audit',
    name: 'Audit log',
    kind: 'custom',
    startedAt: ago(40),
    finishedAt: null,
    stopped: false,
    items: [
      item('item-columns', 'Rename the audit log columns to match the API', 'done', {
        runId: 'sh-w6',
        check: { command: 'pnpm test -- audit', result: 'passed', detail: null },
        changes: { files: 4, added: 30, removed: 30 },
        summary: 'Renamed the columns in the table, its queries and the API docs.',
      }),
      item('item-paging', 'Add cursor pagination to the audit log API', 'working', { runId: 'sh-w7' }),
      item('item-index', 'Add an index for the audit log’s date queries', 'waiting', {}),
    ],
  }
  return {
    ...seed,
    runs: [
      ...(seed.runs ?? []),
      run('sh-src', 'claude', 'Fix the CSV export dropping archived rows', { startedAt: ago(60 * 16), lastEventAt: ago(60 * 15), outputSeenAt: ago(60 * 15) }),
      worker('sh-w1', 'item-archived', 'Keep archived rows in the CSV export', 60 * 14, { waitsOnYou: true }),
      worker('sh-w2', 'item-query', 'Speed up the export query', 60 * 14),
      worker('sh-w3', 'item-stream', 'Stream the CSV export', 60 * 14),
      worker('sh-w4', 'item-pricing', 'Fix the annual switch on the pricing page', 60 * 13),
      worker('sh-w5', 'item-notes', 'Draft the release notes', 60 * 50, { outputSeenAt: ago(60 * 40) }),
      worker('sh-w6', 'item-columns', 'Rename the audit log columns', 40, { lastEventAt: ago(22) }),
      worker('sh-w7', 'item-paging', 'Add cursor pagination to the audit log API', 39, { status: 'running', hasOutput: false, lastEventAt: ago(1) }),
    ],
    events: [
      ...(seed.events ?? []),
      ev('sh-src', 1, 60 * 16, say('user', 'The CSV export drops archived rows. Keep them, marked by a status column.')),
      ev('sh-src', 2, 60 * 15, say('assistant', 'Archived rows are filtered out in src/export/rows.ts. Keeping them needs a call on how they count toward totals.')),
      ev('sh-w1', 1, 60 * 14, say('user', 'Keep archived rows in the CSV export, marked by a status column')),
      ev('sh-w1', 2, 60 * 13, say('assistant', 'Archived rows have no invoice total. Should they export with an empty total, or the total they had before they were archived?')),
      ev('sh-w2', 1, 60 * 14, say('user', 'Speed up the export query for large ledgers')),
      ev('sh-w2', 2, 60 * 12, say('assistant', 'One joined query replaces the per-row lookups. The totals test still fails: the totals now count archived rows.')),
      ev('sh-w3', 1, 60 * 14, say('user', 'Stream the CSV export instead of building it in memory')),
      ev('sh-w3', 2, 60 * 12, say('assistant', 'The export streams rows now, and a 50k-row test covers it.')),
      ev('sh-w4', 1, 60 * 13, say('user', 'Fix the annual switch on the pricing page')),
      ev('sh-w4', 2, 60 * 12, say('assistant', 'The annual switch now updates every tier, Team included.')),
      ev('sh-w5', 1, 60 * 50, say('user', 'Draft the release notes from this week’s merges')),
      ev('sh-w5', 2, 60 * 49, say('assistant', 'Drafted the notes in docs/releases/next.md.')),
      ev('sh-w6', 1, 40, say('user', 'Rename the audit log columns to match the API')),
      ev('sh-w6', 2, 22, say('assistant', 'Renamed the columns in the table, its queries and the API docs.')),
      ev('sh-w7', 1, 39, say('user', 'Add cursor pagination to the audit log API')),
      ev('sh-w7', 2, 20, { type: 'tool.started', name: 'shell', summary: 'rg -n "auditLog" src/api' }),
      ev('sh-w7', 3, 1, { type: 'tool.started', name: 'edit', summary: 'src/api/audit.ts' }),
    ],
    shifts: {
      groups: [...(seed.shifts?.groups ?? []), { id: 'group-docs', name: 'Docs pass', kind: 'custom' }],
      items: [
        ...(seed.shifts?.items ?? []),
        waiting('item-flaky', 'Fix the flaky sweep test', NIGHT_GROUP_ID, ledger, { check: 'pnpm vitest run tests/sweep' }),
        waiting('item-totals', 'Decide how archived rows count toward totals and update the export', NIGHT_GROUP_ID, ledger, { sourceRunId: 'sh-src' }),
        waiting('item-settings', 'Tidy the settings page copy', NIGHT_GROUP_ID, site, { model: 'gpt-6.2-sol', effort: 'medium' }),
        waiting('item-readme', 'Rewrite the README’s setup section', 'group-docs', ledger),
        waiting('item-api-docs', 'Document the export API’s new status column', 'group-docs', ledger),
        waiting('item-search', 'Investigate why search slows down on big ledgers', null, ledger),
      ],
      runs: [audit, lastNight, releasePrep, ...(seed.shifts?.runs ?? [])],
    },
  }
}

/**
 * The sample's published sites, in main's order (newest updated first): Claude artifacts and ChatGPT Sites, some
 * published by a session Orbit lists (a board session, a run Orbit drives) and some by none it knows.
 */
export function sampleSites(now = Date.now()): SiteList {
  const ago = (min: number) => new Date(now - min * 60_000).toISOString()
  const onHome = (type: 'outside' | 'run', id: string, title: string): SiteSession => ({ ref: { type, id }, title })
  const site = (source: SiteSourceId, id: string, title: string, url: string, min: number | null, session: SiteSession | null): Site => ({
    key: `${source}:${id}`,
    source,
    provider: SITE_SOURCES[source].provider,
    title,
    url,
    updatedAt: min === null ? null : ago(min),
    session,
  })
  const artifact = (id: string, title: string, min: number | null, session: SiteSession | null) =>
    site('claude-artifacts', id, title, `https://claude.ai/artifact/${id}`, min, session)
  const chatgpt = (slug: string, title: string, min: number | null, session: SiteSession | null) =>
    site('chatgpt-sites', slug, title, `https://${slug}.fieldnotes.chatgpt.site`, min, session)
  const all: Site[] = [
    artifact('00000000-0000-4000-8000-000000000101', 'Liability cap comparison', 14, onHome('outside', 'o1', 'Check the MSA limitation of liability clause')),
    chatgpt('pricing-tiers', 'Pricing tier comparison', 38, onHome('outside', 'o3', 'Rebuild the tier comparison table from the pricing pages')),
    artifact('00000000-0000-4000-8000-000000000102', 'Competitor onboarding teardown', 55, onHome('outside', 'o4', 'Summarize three competitor onboarding flows')),
    chatgpt('docs-dark-mode', 'Docs site dark mode preview', 50, onHome('run', 'l2', 'Docs site dark mode toggle')),
    artifact('00000000-0000-4000-8000-000000000103', 'Q4 board deck outline', 160, onHome('run', 'd1', 'Draft the Q4 board deck narrative')),
    chatgpt('clause-table', 'Clause comparison table', 60 * 5, onHome('run', 'v2', 'Build the clause comparison table')),
    artifact('00000000-0000-4000-8000-000000000104', 'Webhook handler rename checklist', 60 * 26, onHome('run', 'l1', 'Rename the billing webhook handlers')),
    artifact('00000000-0000-4000-8000-000000000105', 'Team offsite agenda', 60 * 24 * 4, null),
    chatgpt('launch-faq', 'Launch FAQ', null, null),
  ]
  // Main's order: newest updated first, the unknown last.
  const at = (s: Site) => (s.updatedAt ? Date.parse(s.updatedAt) : -Infinity)
  return { sites: all.sort((a, b) => at(b) - at(a)), problems: [], collections: sampleCollections(now), collectionProblems: [] }
}

/**
 * The sample's site collections (site MCPs): one server's staff sites, some the caller's and some a colleague's, and
 * one site with no address yet. Names no real service.
 */
export function sampleCollections(now = Date.now()): SiteCollection[] {
  const ago = (min: number) => new Date(now - min * 60_000).toISOString()
  const key = 'mcp:claude:claude.ai Fieldnotes Sites:staff'
  const site = (id: string, title: string, name: string | null, min: number, owner: string | null): CollectionSite => ({
    key: `${key}:${id}`,
    id,
    title,
    url: name ? `https://${name}.fieldnotes.example/` : null,
    updatedAt: ago(min),
    name,
    mine: owner === null,
    owner,
  })
  return [
    {
      key,
      identity: 'mcp-server:fieldnotes:staff',
      label: 'Fieldnotes Sites',
      via: 'claude',
      sites: [
        site('fs1', 'Renewal pricing one-pager', 'renewal-pricing', 9, null),
        site('fs2', 'Security review checklist', 'security-review', 47, 'Priya Raman'),
        site('fs3', 'Q4 launch microsite', 'q4-launch', 60 * 3, null),
        site('fs4', 'Customer onboarding guide', null, 60 * 20, null),
        site('fs5', 'Support macros reference', 'support-macros', 60 * 24 * 2, 'Diego Alvarez'),
      ],
      error: null,
      readAt: ago(2),
      hasMine: true,
      canChangeTitle: true,
      canChangeAddress: true,
      addressBreaksLinks: true,
    },
  ]
}

/**
 * The sample's standing agents, in main's order (needs you, then failed, then next run), one of each kind the Agents tab
 * shows: a Claude desktop weekday task whose latest run waits on Chad, a Claude cloud routine known as of 2h ago whose
 * last run failed, a paused Codex automation, Codex Cloud tasks (one running), and a source that could not be read.
 */
export function sampleStanding(now = Date.now()): StandingList {
  const ago = (min: number) => new Date(now - min * 60_000).toISOString()
  /** The latest local hour:minute at or before now (on `weekday` when given, Sunday 0), then `back` days earlier. */
  const lastAt = (hour: number, minute: number, back = 0, weekday?: number): Date => {
    const d = new Date(now)
    d.setHours(hour, minute, 0, 0)
    if (d.getTime() > now) d.setDate(d.getDate() - 1)
    if (weekday !== undefined) d.setDate(d.getDate() - ((d.getDay() - weekday + 7) % 7))
    d.setDate(d.getDate() - back)
    return d
  }
  const iso = (d: Date, days = 0) => new Date(d.getTime() + days * 86_400_000).toISOString()
  const run = (id: string, at: string, result: AgentRun['result'], opens = true): AgentRun => ({ id, at, result, opens })
  /** One standing agent as its source reads it: key and provider follow from the source, the rest from `over`. */
  const sample = (source: StandingSourceId, id: string, over: Pick<StandingAgent, 'name' | 'state'> & Partial<StandingAgent>): StandingAgent => ({
    key: `${source}:${id}`,
    provider: source.startsWith('codex') ? 'codex' : 'claude',
    source,
    schedule: null,
    enabled: null,
    lastRun: null,
    nextRunAt: null,
    runs: [],
    opens: true,
    freshness: { kind: 'live' },
    ...over,
  })
  /** A Codex Cloud task as its reader builds it: no schedule or switch, its one run both the last and the only one. */
  const cloudTask = (id: string, name: string, state: StandingAgent['state'], result: AgentRun['result'], min: number): StandingAgent => {
    const last = run(id, ago(min), result)
    return sample('codex-cloud', id, { name, state, lastRun: last, runs: [last], freshness: { kind: 'as-of', at: ago(1) } })
  }
  const brief = lastAt(6, 30)
  const report = lastAt(8, 0, 0, 5)
  const sweep = lastAt(9, 0, 3)
  const agents: StandingAgent[] = [
    sample('claude-desktop', 'morning-brief', {
      name: 'Morning brief',
      schedule: '30 6 * * 1-5',
      enabled: true,
      state: 'needs-you',
      lastRun: run('s-brief-4', iso(brief), 'needs-you'),
      nextRunAt: iso(brief, 1),
      runs: [
        run('s-brief-4', iso(brief), 'needs-you'),
        run('s-brief-3', iso(brief, -1), 'ok'),
        run('s-brief-2', iso(brief, -2), 'ok'),
        run('s-brief-1', iso(brief, -3), 'skipped', false),
      ],
    }),
    sample('claude-cloud', 'trig_01weekly', {
      name: 'Weekly report',
      schedule: '0 8 * * 5',
      enabled: true,
      state: 'failed',
      lastRun: run('r-weekly-2', iso(report), 'failed'),
      nextRunAt: iso(report, 7),
      runs: [run('r-weekly-2', iso(report), 'failed'), run('r-weekly-1', iso(report, -7), 'ok')],
      freshness: { kind: 'as-of', at: ago(120) },
    }),
    sample('codex-app', 'dependency-sweep', {
      name: 'Dependency sweep',
      schedule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
      enabled: false,
      state: 'paused',
      lastRun: run('th-sweep-2', iso(sweep), 'ok'),
      runs: [run('th-sweep-2', iso(sweep), 'ok'), run('th-sweep-1', iso(sweep, -1), 'ok')],
    }),
    cloudTask('task_e_flaky', 'Fix the flaky retry test', 'running', 'running', 12),
    cloudTask('task_e_lint', 'Bump the lint config', 'done', 'ok', 180),
  ]
  return { agents, problems: [{ source: 'claude-desktop', message: 'scheduled-tasks.json in one account folder has a shape Orbit does not know' }] }
}

/** A release history of four releases, newest first, dated back from `day`; the third had nothing to tell. */
export function sampleReleases(day: string): Release[] {
  return [
    {
      version: '0.1.112',
      date: day,
      notes: [
        'A bell beside Settings now lists what each update brought, with a dot when something is new.',
        'Settings > Release notes shows the notes of every release.',
        'Typing in the composer is faster: the weekly usage ratio beside Send no longer redraws on every key.',
      ],
    },
    {
      version: '0.1.111',
      date: addDays(day, -2),
      notes: ['OpenRouter is now a provider: add your key in Settings > Providers to run Codex sessions on OpenRouter\'s Auto routers.'],
    },
    { version: '0.1.110', date: addDays(day, -5), notes: ['Behind-the-scenes fixes and improvements.'] },
    {
      version: '0.1.109',
      date: addDays(day, -9),
      notes: [
        'Right-click menus in windows and session terminals copy text, links and images and paste into inputs.',
        'Opening a session that needs you lands on the first approval or question waiting in its thread.',
      ],
    },
  ]
}

/**
 * Example model listings (Claude Code's initialize, Codex's model/list with the
 * hidden ones, `agy models`), as main's model service keeps them: one entry per model, current set (markCurrent), and
 * Codex's hidden ones passed in as not current.
 */
export function sampleModels(): DiscoveredModels {
  const claude = (id: string, label: string, fast = false): ModelInfo => ({ id, provider: 'claude', label, ...(fast ? { fast: true as const } : {}) })
  const codex = (id: string, label: string, hidden = false): ModelInfo => ({ id, provider: 'codex', label, fast: true, ...(hidden ? { current: false } : {}) })
  return {
    claude: markCurrent('claude', [
      claude('claude-opus-5-5', 'Opus 5.5', true),
      claude('claude-opus-5', 'Opus 5', true),
      claude('claude-sonnet-5-5', 'Sonnet 5.5'),
      claude('claude-sonnet-5', 'Sonnet 5'),
      claude('claude-fable-5-2', 'Fable 5.2'),
      claude('claude-fable-5-1', 'Fable 5.1'),
      claude('claude-haiku-5-5', 'Haiku 5.5'),
      claude('claude-haiku-4-5-20251001', 'Haiku 4.5'),
      claude('claude-fable-5', 'Fable 5'),
      claude('claude-opus-4-8', 'Opus 4.8', true),
      claude('claude-opus-4-7', 'Opus 4.7'),
      claude('claude-opus-4-6', 'Opus 4.6'),
      claude('claude-sonnet-4-6', 'Sonnet 4.6'),
    ]),
    codex: markCurrent('codex', [
      codex('gpt-6.2-sol', 'GPT-6.2 Sol'),
      codex('gpt-6.2-astra', 'GPT-6.2 Astra'),
      codex('gpt-6.1-terra', 'GPT-6.1 Terra'),
      codex('gpt-reserve', 'GPT-Reserve', true),
      codex('gpt-6.1-sol', 'GPT-6.1 Sol'),
      codex('gpt-6-astra', 'GPT-6 Astra'),
      codex('gpt-6-sol', 'GPT-6 Sol'),
      codex('gpt-6-luna', 'GPT-6 Luna'),
      codex('gpt-5.6-sol', 'GPT-5.6 Sol', true),
      codex('gpt-5.6-terra', 'GPT-5.6 Terra', true),
      codex('gpt-5.6-luna', 'GPT-5.6 Luna'),
      codex('codex-auto-review', 'Codex Auto Review', true),
    ]),
    gemini: markCurrent('gemini', [{ id: 'gemini-4-hydrogen', provider: 'gemini', label: 'Gemini 4 Hydrogen' }]),
  }
}

/** The sample workspace the fixture app opens with. */
export function sampleSeed(now = Date.now()): FixtureSeed {
  const ago = (min: number) => new Date(now - min * 60_000).toISOString()
  const harborTree = { name: 'collector', path: '~/work/harbor/.claude/worktrees/collector' }
  const cardTree = { name: 'card-check', path: '~/work/research/.claude/worktrees/card-check' }
  /** Where a session folder's code stands in git, as main's probe stores it. */
  const gitAt = (over: Pick<GitProgress, 'branch' | 'state'> & Partial<GitProgress>): GitProgress => ({
    head: '1111111',
    changed: 0,
    ahead: 0,
    base: 'main',
    gone: false,
    ...over,
  })
  // One per folder, as the probe reads them: every state, a removed worktree that merged, and a detached HEAD.
  const researchGit = gitAt({ branch: 'onboarding-flows', state: 'uncommitted', changed: 2, ahead: 1 })
  const pricingGit = gitAt({ branch: 'tier-comparison-rebuild-from-workbook', state: 'merged' })
  const orbitGit = gitAt({ branch: 'main', state: 'clean' })
  const r = (id: string, provider: Run['provider'], title: string, extra: Partial<Run>): Run => ({
    id,
    provider,
    model: DEFAULT_MODEL[provider].model,
    effort: defaultEffort(DEFAULT_MODEL[provider].model),
    fast: false,
    permissionProfile: 'auto',
    folder: '~/work/scratch',
    extraFolders: [],
    extraFoldersSet: false,
    nativeRef: `native-${id}`,
    origin: 'orbit',
    status: 'idle',
    error: null,
    startedAt: ago(40),
    lastEventAt: ago(1),
    endedAt: null,
    hasOutput: false,
    outputSeenAt: null,
    title,
    generatedTitle: null,
    sessionTitle: null,
    sessionSync: null,
    waitsOnYou: false,
    outside: null,
    ...extra,
  })
  const ev = (runId: string, seq: number, minAgo: number, event: NormalizedEvent): RunEvent => ({
    runId,
    seq,
    at: ago(minAgo),
    event,
  })

  const approvalPrompt = {
    method: 'item/commandExecution/requestApproval',
    params: {
      command: 'pandoc MSA-v2.docx MSA-v3-redline.docx -o compare.md',
      cwd: '~/work/vendor-contracts',
      reason: 'Writes compare.md in the vendor contracts folder',
    },
  }
  const editPath = '/Users/me/work/vendor-contracts/notes/redline-summary.md'
  const editPrompt = {
    tool_name: 'Edit',
    input: {
      file_path: editPath,
      old_string: '## Liability\n\nNo changes yet.',
      new_string:
        '## Liability\n\n- Cap drops from 12 to 6 months of fees.\n- Indemnity no longer covers data incidents.\n- Renewal notice shortens from 60 to 30 days.',
      replace_all: false,
    },
    description: 'Adds the three liability changes to the summary',
    sessionScope: `Edit(/${editPath})`,
  }
  const questionPrompt = {
    tool_name: 'AskUserQuestion',
    input: {
      questions: [
        {
          header: 'Priority',
          question: 'Which change should the pushback lead with?',
          multiSelect: false,
          options: [
            { label: 'Liability cap', description: 'Back to 12 months of fees' },
            { label: 'Data incident indemnity', description: 'Restore coverage for data incidents' },
            { label: 'Renewal notice', description: 'Back to 60 days' },
          ],
        },
        {
          header: 'Send to',
          question: 'Who should the redline summary go to?',
          multiSelect: true,
          options: [
            { label: 'Legal', description: 'Owns the final language' },
            { label: 'Procurement', description: 'Tracks the renewal date and needs the new notice period before the auto-renewal window opens next quarter' },
          ],
        },
      ],
    },
  }

  const pushPrompt = {
    tool_name: 'Bash',
    input: { command: 'git push -u origin rename-webhook-handlers' },
    description: 'Pushes the rename branch to origin',
  }

  const o = (
    id: string,
    provider: 'claude' | 'codex',
    folder: string | null,
    line: string,
    min: number,
    lastTurn: OutsideRow['lastTurn'] = 'completed',
  ): OutsideRow => ({
    id,
    kind: 'outside',
    provider,
    title: null,
    sync: null,
    firstMessage: line,
    folder,
    extraFolders: [],
    lastActivityAt: ago(min),
    lastTurn,
    recordActivityAt: ago(min),
    // A sample turn in progress runs live, as a Claude session's process would.
    processRunning: lastTurn === 'in_progress' ? true : null,
    // o7 stands for a Claude session run in a terminal: it has no app, only its resume command.
    opensIn: id === 'o7' ? null : provider,
    resumeCommand: resumeCommand({ provider }, id),
    // o2 stands for a session Claude asked Chad a question in, on a question card.
    needsYou: id === 'o2',
    ...(id === 'o2' ? { waitingReason: 'question' as const } : {}),
    seenAt: null,
    markedDoneAt: null,
    parentId: null,
    // The fixture's sessions have no native refs: the id stands in for one.
    cardKey: sessionCardKey(provider, `fixture-${id}`),
  })
  // o9 stands for a desktop session that started side sessions o10 to o12 (one working, one that asked Chad something in
  // its last message, one done).
  const side = (row: OutsideRow, title: string, over: Partial<OutsideRow> = {}): OutsideRow => ({ ...row, title, parentId: 'o9', ...over })
  /** A check a sample session left (row `rowId`, so its native ref is `fixture-<rowId>`), made `min` minutes ago. */
  const check = (id: string, text: string, provider: Provider, rowId: string, title: string, min: number): Todo => ({
    id, text, dueOn: null, origin: 'session', source: { provider, nativeRef: `fixture-${rowId}`, title, runId: null, opens: true },
    state: 'open', kind: 'check', createdBy: 'for_you', createdAt: ago(min), closedAt: null, closedBy: null, closeWhy: null,
    lastEvent: { id: `te-${id}`, by: 'for_you', kind: 'added' }, groupId: null, sent: null, screen: null,
  })

  const day = todayLocal(now)
  return {
    settings: { 'ui.layout': 'top', 'ui.selected': 'board', [AGENT_PREFERRED_KEY]: 'claude' },
    agents: everyAgent('installed'),
    models: sampleModels(),
    // A downloaded update, so the preview shows the update badge.
    update: '0.2.0',
    // The bell, newest first: a read Needs you from a minute ago (its tone tinted); a session's notification from
    // minutes ago and the newest release, both unread (the dot shows, two unread); a session's from yesterday that said only its title, and the release before, read.
    // Settings > Release notes lists four releases, one with no notes.
    notifications: (() => {
      const [newest, before] = sampleReleases(day).map((r, i) => ({
        id: `release:${r.version}`, kind: 'release' as const, title: releaseTitle(r.version), version: r.version, notes: r.notes, date: r.date, read: i > 0,
      }))
      const fromSession = (n: number, row: string, provider: Provider, session: string, title: string, body: string, min: number, read: boolean, needsYou = false): OrbitNotification => ({
        id: `session:${n}`, kind: 'session', title, body, session, link: sessionLink(provider, `fixture-${row}`), at: ago(min), read, needsYou,
      })
      return [
        fromSession(3, 'o12', 'claude', 'Orbit: todo due dates', 'Needs you', 'Follow-up', 1, true, true),
        fromSession(2, 'o12', 'claude', 'Orbit: todo due dates', 'Due date editor fixed', 'The picker keeps the day you chose across time zones. Ready for review.', 4, false),
        newest!,
        fromSession(1, 'o5', 'codex', 'Pull the public pricing pages into a table', 'Pricing table ready', '', 24 * 60, true),
        before!,
      ]
    })(),
    releaseNotes: { releases: sampleReleases(day), error: null },
    // One provider per usage shape: Claude on monthly credits only, Codex near its weekly limit, Gemini comfortable.
    usage: {
      claude: {
        provider: 'claude',
        state: 'ok',
        headline: { label: 'Monthly credits', kind: 'monthly', percentUsed: 25, resetsAt: null },
        windows: [{ label: 'Monthly credits', kind: 'monthly', percentUsed: 25, resetsAt: null }],
        checkedAt: ago(2),
      },
      codex: {
        provider: 'codex',
        state: 'ok',
        headline: { label: 'Weekly', kind: 'weekly', percentUsed: 78, resetsAt: new Date(now + 4 * 86_400_000).toISOString() },
        windows: [
          { label: 'Session', kind: 'session', percentUsed: 18, resetsAt: new Date(now + 3 * 3_600_000).toISOString() },
          { label: 'Weekly', kind: 'weekly', percentUsed: 78, resetsAt: new Date(now + 4 * 86_400_000).toISOString() },
        ],
        checkedAt: ago(1),
      },
      gemini: {
        provider: 'gemini',
        state: 'ok',
        headline: { label: 'Gemini Models weekly', kind: 'weekly', percentUsed: 40, resetsAt: new Date(now + 6 * 86_400_000).toISOString() },
        windows: [{ label: 'Gemini Models weekly', kind: 'weekly', percentUsed: 40, resetsAt: new Date(now + 6 * 86_400_000).toISOString() }],
        checkedAt: ago(3),
      },
    },
    hours: { agentMs: 136.8 * 3_600_000, previousAgentMs: 112.4 * 3_600_000 },
    standing: sampleStanding(now),
    sites: sampleSites(now),
    // The docs-site run's tools were kept from ~/Documents, so its thread shows the folder notice.
    blockedFolders: { l2: ['~/Documents'] },
    todos: [
      {
        id: 't1', text: 'Follow up with Northwind', dueOn: day, origin: 'manual', source: null, state: 'open', kind: 'yours',
        createdBy: 'chad', createdAt: ago(60 * 20), closedAt: null, closedBy: null, closeWhy: null, lastEvent: { id: 'te1', by: 'chad', kind: 'added' },
        groupId: null, sent: null, screen: null,
      },
      {
        id: 't2', text: 'Separate PR for the retry logic', dueOn: null, origin: 'session',
        source: { provider: 'claude', nativeRef: '00000000-0000-4000-8000-000000000106', title: 'Rename the billing webhook handlers', runId: 'l1', opens: true },
        state: 'open', kind: 'yours', createdBy: 'for_you', createdAt: ago(35), closedAt: null, closedBy: null, closeWhy: null, lastEvent: { id: 'te2', by: 'for_you', kind: 'added' },
        groupId: null, sent: null, screen: null,
      },
      // The checks on the o8 and o9 cards (the fixture's sessions use `fixture-<id>` as their native ref): the cards list
      // them while they are open.
      check('c-o8-1', 'After the update, open the November workbook and confirm the seat counts match billing', 'codex', 'o8', 'Reconcile the seat counts against billing', 70),
      check('c-o8-2', 'Try the reconcile script on December once it lands', 'codex', 'o8', 'Reconcile the seat counts against billing', 70),
      check('c-o9-1', 'After the release, start a side session from a card and check it nests under its parent', 'claude', 'o9', 'Orbit: child sessions', 25),
    ],
    suggestions: [
      {
        id: 'ts1',
        op: {
          op: 'close',
          id: 't2',
          why: 'the retry logic went out in its own PR in the Codex session this afternoon, and the pricing sync has run clean three times since',
        },
        targetId: 't2',
        state: 'pending',
        createdAt: ago(10),
      },
    ],
    // Costs at API prices: o3 a sum so far (its long record is still being read); o13's card adds its side session
    // o14's; o1 used a model the price table has no price for beside priced ones, o5 only such a model; o7 came to
    // under a cent.
    outside: [
      {
        ...o('o1', 'claude', '~/work/vendor-contracts', 'Check the MSA limitation of liability against our template', 12),
        cost: { usd: 2.37, unpriced: ['claude-sonnet-5-preview'], partial: false },
      },
      o('o2', 'claude', '~/work/vendor-contracts', 'Draft the pushback email on the renewal notice', 95),
      {
        ...o('o3', 'codex', '~/work/pricing-model', 'Rebuild the tier comparison table from the workbook', 40),
        git: pricingGit,
        cost: { usd: 4.12, unpriced: [], partial: true },
      },
      // Working sessions time their turn where an idle card shows its age, their latest step on hover: a tool call, or a line of text.
      {
        ...o('o4', 'claude', '~/work/research', 'Summarize three competitor onboarding flows', 1, 'in_progress'),
        step: {
          tool: { name: 'Read', summary: '~/work/research/competitors/onboarding-teardown-notes.md' },
          text: null,
          startedAt: ago(1.2),
          thought: 'Comparing time to first value across the three signup flows before writing up the timings',
        },
        git: researchGit,
      },
      // A detached HEAD: the chip shows the short sha in the branch's place.
      {
        ...o('o5', 'codex', '~/work/pricing-pages', 'Pull the public pricing pages into a table', 200),
        git: gitAt({ branch: null, head: '2222222', state: 'clean' }),
        cost: { usd: 0, unpriced: ['gpt-5.5-codex-mini'], partial: false },
      },
      // o6 ran in a worktree since shipped and removed, so its chip keeps the last state, merged, dimmed.
      {
        ...o('o6', 'claude', cardTree.path, 'Which of these flows asks for a credit card first?', 260),
        worktree: cardTree,
        git: gitAt({ branch: 'claude/card-check', head: '3333333', state: 'merged', gone: true }),
      },
      { ...o('o7', 'claude', null, 'Quick question about date math', 60 * 30), cost: { usd: 0.003, unpriced: [], partial: false } },
      {
        ...o('o8', 'codex', '~/work/pricing-model', 'Reconcile the seat counts against billing', 75, 'in_progress'),
        step: { tool: { name: 'shell', summary: 'python3 scripts/reconcile_seats.py --month 2026-11 --billing exports/billing.csv' }, text: null, startedAt: ago(0.7) },
        tickets: [linearTicket('DEMO-27', 'Seat counts drift from billing', 'started', 'In Progress', 'Billing counts seats at invoice time; the workbook counts them at month end.')],
        git: pricingGit,
      },
      {
        ...o('o9', 'claude', '~/work/orbit', 'Build child sessions on the board', 20),
        title: 'Orbit: child sessions',
        git: orbitGit,
      },
      side(
        { ...o('o10', 'claude', '~/work/orbit', 'Collapse the Previous work column', 2, 'in_progress'), step: { tool: null, text: 'The column folds now; checking the empty state next.', startedAt: ago(64) } },
        'Orbit: collapsible Previous work',
        { git: orbitGit },
      ),
      side(o('o11', 'claude', '~/work/orbit', 'Add the approval hook', 8), 'Orbit: approval signal', { needsYou: true, waitingReason: 'text', git: orbitGit }),
      side(o('o12', 'claude', '~/work/orbit', 'Fix the due date editor', 50), 'Orbit: todo due dates', { seenAt: ago(5), git: orbitGit }),
      // o13 stands for a session whose turn ended while a codex review it started runs in the background; its side
      // session o14 waits on a background test run too, so the card's hourglass names both jobs on hover. It runs in a
      // worktree on a branch with commits not yet on main, so its card shows the git chip.
      // It also created the plan's Linear tickets, some finished, so its title leads with their progress chip.
      {
        ...o('o13', 'claude', harborTree.path, 'Review the import changes', 6),
        title: 'Harbor: review gate',
        jobs: [FIXTURE_JOBS[1]!],
        cost: { usd: 5.2, unpriced: [], partial: false },
        worktree: harborTree,
        git: gitAt({ branch: 'claude/collector', head: '4444444', state: 'committed', ahead: 4 }),
        tickets: [
          linearTicket('DEMO-31', 'Make imports resumable', 'completed', 'Done', 'Save the last completed batch so a retry can resume an import.'),
          linearTicket('DEMO-32', 'Validate the sample records', 'completed', 'Done', 'Reject invalid records and report the row numbers.'),
          linearTicket('DEMO-33', 'Show import progress', 'started', 'In Progress', 'Report the number of rows processed as each batch finishes.'),
          linearTicket('DEMO-34', 'Remove the old import command', 'canceled', 'Canceled', null),
          linearTicket('DEMO-35', 'Review the import changes', 'unstarted', 'Todo', 'Run simplify and code review on the final diff before merge.'),
        ],
      },
      {
        ...o('o14', 'claude', '~/work/harbor', 'Run the integration suite', 4),
        title: 'Harbor: integration suite',
        parentId: 'o13',
        jobs: [FIXTURE_JOBS[0]!],
        cost: { usd: 1.6, unpriced: [], partial: false },
      },
      // o16's turn ended while the review workflow it launched runs on, so the Agents tab's Running now lists it.
      {
        ...o('o16', 'claude', '~/work/orbit', 'Run the gate on the agents tab', 3),
        title: 'Orbit: agents tab gate',
        jobs: [{ id: 'wf_7c1d', kind: 'workflow', name: 'Gate review workflow', startedAt: ago(9), activity: null }],
        git: orbitGit,
      },
      // o15 sits in Chad's "Orbit UI" group with o9 (see board below).
      { ...o('o15', 'claude', '~/work/orbit', 'Pin and group cards on the board', 30), title: 'Orbit: card tools', git: orbitGit },
    ],
    // Chad grouped the two Orbit sessions and pinned the pricing table session.
    board: {
      groups: [{ id: 'group-orbit', label: 'Orbit UI' }],
      groupOf: { [sessionCardKey('claude', 'fixture-o9')]: 'group-orbit', [sessionCardKey('claude', 'fixture-o15')]: 'group-orbit' },
      pinned: [sessionCardKey('codex', 'fixture-o5')],
    },
    // o4's session waits on this Bash approval in Claude, answered from its thread view.
    outsideApprovals: [
      {
        id: 'oa1',
        provider: 'claude',
        sessionId: 'o4',
        tool: 'Bash',
        details: ['node scripts/time-to-value.mjs --flows acme,northwind,globex'],
        reason: 'Time each onboarding flow to first value',
        cwd: '~/work/research',
        always: 'Bash commands that start with "node scripts/time-to-value.mjs" in ~/work/research',
        cut: null,
        expandable: false,
        at: ago(1),
        expiresAt: new Date(now + 9 * 60_000).toISOString(),
      },
    ],
    taskLists: {
      o4: [
        { text: 'Read the three signup pages', status: 'completed' },
        { text: 'Compare the first screens', status: 'completed' },
        { text: 'Time each flow to first value', status: 'completed' },
        { text: 'Write up the timings', status: 'in_progress' },
        { text: 'Check the Globex export step', status: 'pending' },
        { text: 'Summarize for the pricing doc', status: 'pending' },
      ],
    },
    threads: {
      o4: {
        items: [
          { kind: 'user', id: 'o4-1', text: 'Summarize three competitor onboarding flows', at: ago(14) },
          { kind: 'tools', id: 'o4-2', calls: [{ name: 'WebFetch', summary: 'https://example.com/signup' }, { name: 'WebFetch', summary: 'https://example.org/start' }] },
          {
            kind: 'assistant',
            id: 'o4-3',
            text: '**Short answer:** two of the three ask for a work email first.\n\n## The three flows\n\n1. **Acme** asks for a work email, then a team name.\n2. **Northwind** asks for a work email and sends a code.\n3. **Globex** starts with a template picker and asks for an account only on export.\n\n| Flow | First screen | Account at |\n|:--|:--|:--|\n| Acme | Work email | Step 1 |\n| Northwind | Work email | Step 1 |\n| Globex | Templates | Export |\n\nThe pages I read are in `notes/onboarding.md`; the Globex one is at https://example.org/start.',
            at: ago(10),
          },
          { kind: 'user', id: 'o4-4', text: 'Add the time to first value for each.', at: ago(3) },
          { kind: 'tools', id: 'o4-5', calls: [{ name: 'Read', summary: 'notes/onboarding.md' }] },
          { kind: 'shell', id: 'o4-5s', command: 'ls notes', stdout: 'onboarding.md\ntimings.csv', stderr: '', at: ago(3) },
          {
            kind: 'assistant',
            id: 'o4-6',
            // Every Markdown element and a fenced block per highlighted language, for checking text themes.
            text: [
              '### Time to first value',
              '',
              'Measured from the first screen to the first *useful* result, ~~including~~ excluding email verification. See the [timing notes](https://example.com/notes) and `notes/onboarding.md`.',
              '',
              '> Globex is fastest because it defers the account until export.',
              '',
              '- **Acme:** 4 min',
              '- **Northwind:** 6 min (code by email)',
              '- **Globex:** under 1 min',
              '',
              '#### How it was timed',
              '',
              '```ts',
              '// Seconds from first paint to first result',
              'export async function timeToValue(flow: Flow): Promise<number> {',
              "  const start = performance.now()",
              '  await flow.run({ retries: 3, label: `ttv-${flow.id}` })',
              '  return (performance.now() - start) / 1000',
              '}',
              '```',
              '',
              '```json',
              '{ "flow": "globex", "seconds": 42.5, "account": false, "steps": null }',
              '```',
              '',
              '```diff',
              '@@ -1,3 +1,3 @@',
              ' | Flow | First screen |',
              '-| Globex | Signup |',
              '+| Globex | Template picker |',
              '```',
              '',
              '```bash',
              '# rerun the timings against last month and write the report',
              'pnpm ttv --flows "$FLOWS" --out results.json --baseline results/2026-11-baseline.json --runs 5 --report docs/time-to-value.md',
              '```',
              '',
              '```python',
              '@dataclass',
              'class Result:',
              '    def seconds(self) -> float:',
              "        return round(self.ms / 1000, 1)  # one decimal",
              '```',
            ].join('\n'),
            at: ago(2),
          },
          {
            kind: 'assistant',
            id: 'o4-7',
            // A decisions answer: numbered items, each a bold label and a few sentences, as agents ask for a call.
            text: [
              '## Decisions I need',
              '',
              '1. **Scope:** I recommend timing the desktop flows now and mobile as its own pass later. The mobile pages gate on an app install, so their timings would measure the store, not the product.',
              '2. **Baseline:** I would rerun Acme on a fresh account, because the first run reused a cached team. That changes its number in `results.json`.',
              '3. **Format:** a table in the pricing doc, unless you want a chart.',
              '',
              'Once you answer these, I will write it up and link it from the pricing doc.',
              '',
              // A collapsible block, as agents fold away the detail behind an answer.
              '<details><summary>Rulings I made, in order</summary>',
              '',
              '1. **Idle cut:** a page idle for 30 seconds stops the clock, so a stalled load does not count as time to value.',
              "2. **Email codes:** Northwind's code step counts, because a new user cannot skip it.",
              '   - the code arrives in under 10 seconds',
              '   - pasting it is part of the flow',
              '3. **Templates:** Globex runs with its default template.',
              '</details>',
            ].join('\n'),
            at: ago(1),
          },
          {
            kind: 'user',
            id: 'o4-8',
            // A multi-line reply with numbering and blank lines, kept as typed.
            text: '1. agree\n2. yes, rerun it on a fresh account\n3. table is fine\n\nAlso check whether Globex asks for a card before export. If it does, that changes the story for the pricing page.',
            at: ago(0),
          },
        ],
      },
      o3: {
        items: [
          { kind: 'user', id: 'o3-1', text: 'Rebuild the tier comparison table from the workbook', at: ago(48) },
          {
            kind: 'tools',
            id: 'o3-2',
            calls: [
              { name: 'shell', summary: 'rg --files -g "*.xlsx"' },
              { name: 'shell', summary: 'sed -n 1,120p scripts/tiers.py' },
              { name: 'shell', summary: 'cat data/tiers.csv' },
            ],
          },
          { kind: 'assistant', id: 'o3-3', text: 'The workbook has a fourth tier the table is missing. I added it and regenerated the table:\n\n```sh\npython scripts/tiers.py --out docs/tiers.md\n```', at: ago(44) },
          { kind: 'tools', id: 'o3-4', calls: [{ name: 'apply_patch', summary: 'scripts/tiers.py' }, { name: 'shell', summary: 'python scripts/tiers.py --out docs/tiers.md' }] },
          { kind: 'assistant', id: 'o3-5', text: 'Done. `docs/tiers.md` now lists **Starter**, **Team**, **Business** and **Enterprise**.', at: ago(40) },
        ],
      },
      // A working session with no thinking to show: its live status leads with the step itself.
      o8: {
        items: [
          { kind: 'user', id: 'o8-1', text: 'Reconcile the seat counts against billing', at: ago(6) },
          { kind: 'tools', id: 'o8-2', calls: [{ name: 'shell', summary: 'ls exports' }, { name: 'shell', summary: 'sed -n 1,80p scripts/reconcile_seats.py' }] },
          { kind: 'assistant', id: 'o8-3', text: 'Billing counts seats at invoice time and the workbook at month end. Running the reconcile for November now.', at: ago(1) },
        ],
      },
      // A desktop session whose turn ended on a question in the app's next-step box, with its one-tap answers.
      o11: {
        items: [
          { kind: 'user', id: 'o11-1', text: 'Add the approval hook', at: ago(12) },
          { kind: 'tools', id: 'o11-2', calls: [{ name: 'Edit', summary: 'src/main/hooks/approvalHook.ts' }, { name: 'Bash', summary: 'node --run test' }] },
          {
            kind: 'assistant',
            id: 'o11-3',
            text: 'The hook forwards Claude approvals to Orbit now, and the tests pass. Codex has no hook yet: should I add one the same way, or leave Codex approvals in its app?',
            at: ago(8),
          },
        ],
        ask: { id: 'toolu_o11', text: 'Add the same approval hook for Codex?', actions: ['Yes, add it', 'No, Claude only'] },
      },
      o7: {
        items: [
          { kind: 'user', id: 'o7-1', text: 'Quick question about date math', at: ago(60 * 30) },
          { kind: 'assistant', id: 'o7-2', text: 'Adding a month to January 31 gives February 28 or 29 in most libraries: they clamp to the last day of the month rather than rolling over.', at: ago(60 * 30) },
        ],
      },
    },
    runs: [
      r('v1', 'claude', 'Summarize the redlines in the MSA', {
        folder: '~/work/vendor-contracts',
        startedAt: ago(52),
        lastEventAt: ago(3),
        status: 'running',
        generatedTitle: 'MSA redline summary and liability flags',
      }),
      r('v2', 'codex', 'Build the clause comparison table', {
        folder: '~/work/vendor-contracts',
        startedAt: ago(20),
        lastEventAt: ago(1),
        status: 'running',
      }),
      r('p1', 'codex', 'Rebuild the pricing workbook model', { folder: '~/work/pricing-model', extraFolders: ['~/work/ledger', '~/work/board-deck'], startedAt: ago(14), lastEventAt: ago(0.5), status: 'running' }),
      r('d1', 'claude', 'Draft the Q4 board deck narrative', { folder: '~/work/board-deck', startedAt: ago(180), lastEventAt: ago(150), hasOutput: true }),
      // Runs started from the board's composer: one working and waiting on an approval, one finished.
      r('l1', 'claude', 'Rename the billing webhook handlers', {
        folder: '~/work/ledger',
        nativeRef: '00000000-0000-4000-8000-000000000106',
        startedAt: ago(9),
        lastEventAt: ago(0.5),
        status: 'running',
      }),
      r('l2', 'codex', 'Add a dark mode toggle to the docs site', {
        folder: '~/work/docs-site',
        nativeRef: '00000000-0000-7000-8000-000000000107',
        startedAt: ago(70),
        lastEventAt: ago(48),
        hasOutput: true,
        generatedTitle: 'Docs site dark mode toggle',
      }),
      r('d2', 'codex', 'Build the velocity chart data from the metrics folder', {
        folder: '~/work/board-deck',
        startedAt: ago(120),
        lastEventAt: ago(95),
        hasOutput: true,
        outputSeenAt: ago(90),
      }),
    ],
    events: [
      ev('v1', 1, 52, { type: 'message', role: 'user', text: 'Summarize the redlines in the MSA and flag anything that changes liability.', final: true }),
      ev('v1', 2, 51, { type: 'tool.started', name: 'Read', summary: 'MSA-v3-redline.docx' }),
      ev('v1', 3, 48, { type: 'message', role: 'assistant', text: 'Three changes matter: the liability cap moved from 12 to 6 months of fees, indemnity now excludes data incidents, and auto-renewal notice went from 60 to 30 days.', final: true }),
      ev('v1', 4, 4, { type: 'message', role: 'user', text: 'Which of these should we push back on first?', final: true }),
      ev('v1', 5, 3, { type: 'request.opened', providerRequestId: 'q1', kind: 'question', prompt: questionPrompt }),
      ev('v1', 6, 2, { type: 'request.opened', providerRequestId: 'e1', kind: 'approval', prompt: editPrompt }),
      ev('v2', 1, 20, { type: 'message', role: 'user', text: 'Build a clause comparison table from both versions into compare.md.', final: true }),
      ev('v2', 2, 18, { type: 'tool.started', name: 'shell', summary: 'pandoc MSA-v2.docx MSA-v3-redline.docx -t markdown' }),
      ev('v2', 3, 1, { type: 'request.opened', providerRequestId: '7', kind: 'approval', prompt: approvalPrompt }),
      ev('p1', 1, 14, { type: 'message', role: 'user', text: 'Rebuild the pricing workbook so seat tiers drive the annual totals.', final: true }),
      ev('p1', 2, 12, { type: 'message', role: 'assistant', text: 'Reading the current workbook and the tier sheet first.', final: false }),
      ev('p1', 3, 11, { type: 'tool.started', name: 'shell', summary: 'python scripts/read_workbook.py pricing.xlsx' }),
      ev('p1', 4, 2, { type: 'tool.started', name: 'apply_patch', summary: 'model/tiers.py' }),
      ev('d1', 1, 180, { type: 'message', role: 'user', text: 'Draft the Q4 board deck narrative from the 3Ps and the metrics folder.', final: true }),
      ev('d1', 2, 175, { type: 'tool.started', name: 'Glob', summary: 'metrics/**/*.csv' }),
      ev('d1', 3, 150, { type: 'message', role: 'assistant', text: 'The narrative is in deck-narrative.md: five sections, velocity up 18 percent quarter over quarter, two hiring asks.', final: true }),
      ev('l1', 1, 9, { type: 'message', role: 'user', text: 'Rename the billing webhook handlers to match the event names, then push the branch.', final: true }),
      ev('l1', 2, 8.5, { type: 'tool.started', name: 'Grep', summary: 'handleInvoice' }),
      ev('l1', 3, 8.4, { type: 'tool.started', name: 'Read', summary: 'src/billing/webhooks.ts' }),
      ev('l1', 4, 8.2, { type: 'tool.started', name: 'Read', summary: 'src/billing/events.ts' }),
      ev('l1', 5, 7, { type: 'message', role: 'assistant', text: 'Four handlers use the old names. I will rename them to invoice.paid, invoice.failed, subscription.renewed and subscription.cancelled, and update the router and tests.', final: true }),
      ev('l1', 6, 5, { type: 'tool.started', name: 'Edit', summary: 'src/billing/webhooks.ts' }),
      ev('l1', 7, 4, { type: 'tool.started', name: 'Edit', summary: 'src/billing/router.ts' }),
      ev('l1', 8, 3, { type: 'tool.started', name: 'Bash', summary: 'pnpm vitest run tests/billing' }),
      ev('l1', 9, 1, { type: 'message', role: 'assistant', text: 'Renamed, and the 31 billing tests pass. Pushing the branch next.', final: true }),
      ev('l1', 10, 0.5, { type: 'request.opened', providerRequestId: 'push1', kind: 'approval', prompt: pushPrompt }),
      ev('l2', 1, 70, { type: 'message', role: 'user', text: 'Add a dark mode toggle to the docs site header that remembers the choice.', final: true }),
      ev('l2', 2, 68, { type: 'tool.started', name: 'shell', summary: 'rg -l "ThemeProvider" src' }),
      ev('l2', 3, 66, { type: 'tool.started', name: 'apply_patch', summary: 'src/components/Header.tsx' }),
      ev('l2', 4, 60, { type: 'tool.started', name: 'apply_patch', summary: 'src/theme/useTheme.ts' }),
      ev('l2', 5, 55, { type: 'tool.started', name: 'shell', summary: 'pnpm build' }),
      ev('l2', 6, 48, { type: 'message', role: 'assistant', text: 'The header has a sun and moon toggle now. The choice is saved in localStorage and falls back to the system setting, and the build passes.', final: true }),
      ev('d2', 1, 120, { type: 'message', role: 'user', text: 'Build the velocity chart data from the metrics folder into velocity.csv.', final: true }),
      ev('d2', 2, 110, { type: 'tool.started', name: 'shell', summary: 'python scripts/velocity.py metrics/ > velocity.csv' }),
      ev('d2', 3, 95, { type: 'message', role: 'assistant', text: 'velocity.csv has 13 weeks of merged PRs per engineer; the chart slide can read it directly.', final: true }),
    ],
    pending: [
      {
        id: 'pend-push',
        runId: 'l1',
        providerRequestId: 'push1',
        kind: 'approval',
        state: 'open',
        prompt: pushPrompt,
      },
      {
        id: 'pend-edit',
        runId: 'v1',
        providerRequestId: 'e1',
        kind: 'approval',
        state: 'open',
        prompt: editPrompt,
      },
      {
        id: 'pend-approval',
        runId: 'v2',
        providerRequestId: '7',
        kind: 'approval',
        state: 'open',
        prompt: approvalPrompt,
      },
      {
        id: 'pend-question',
        runId: 'v1',
        providerRequestId: 'q1',
        kind: 'question',
        state: 'open',
        prompt: questionPrompt,
      },
    ],
  }
}
