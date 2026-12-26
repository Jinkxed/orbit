import { McpProgress } from './providers/mcpProgress'
import { codexTrackerGuidance, recordTrackerRefusal } from './tickets/policy'
import { mkdtempSync, readdirSync, readFileSync, rmSync, watch as watchFs, writeFileSync } from 'node:fs'
import { lstat, mkdir, readlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { app, autoUpdater as nativeUpdater, BrowserWindow, clipboard, dialog, Menu, nativeImage, Notification, powerMonitor, powerSaveBlocker, protocol, session, shell, Tray } from 'electron'
import { refreshVortexIcon } from './dockIcon'
import { wakeFollowUps } from './mobile/controls'
import { mobileMenu } from './mobile/menu'
import { savedGround, startThemes, watchThemes } from './themes'
import { DEFAULT_SIZE, keepPlace, savedPlace, savePlace } from './windowBounds'
import type { DatabaseSync } from 'node:sqlite'
import { APPROVAL_HOOK_KEYS, approvalHookOn, HOOK_PROVIDERS } from '../shared/approvalHook'
import { ATTACHMENT_SCHEME } from '../shared/attachments'
import { CHROME_KEYS, isChromeProvider } from '../shared/chrome'
import { chromeFor, chromeInstalled } from './chrome'
import { isCliProvider, PROVIDERS, type ChangeEvent, type CliProvider, type Provider, type Run } from '../shared/types'
import { errorMessage } from '../shared/errors'
import { sessionKey } from '../shared/thread'
import { isOrbitDriven } from '../shared/outside'
import { workNoticeEnabled, type WorkNoticeKey } from '../shared/workNotices'
import { forYouRunHooks } from './foryou/queue'
import { ForYouRunner } from './foryou/runner'
import { serveAttachment } from './attachments'
import { LOCAL_IMAGE_SCHEME, localImageUrl } from '../shared/localImages'
import { readImageFile, serveLocalImage, thumbnailMayTouch } from './localImages'
import { createAgents, defaultAgentChoice, providerShown } from './agents'
import { assertShiftProvider, parseShiftSettings, SHIFT_SETTINGS_KEY, shiftStartingChoice } from '../shared/shifts'
import { createUsageService, readsUsage, type UsageService } from './usage/service'
import { fetchAgyUsage, fetchClaudeUsage, fetchCodexUsage } from './usage/fetch'
import { fetchCopilotUsage } from './usage/copilot'
import { parseCodexRateLimits } from './usage/parse'
import { createModelService, type ModelService } from './models/service'
import { fetchAgyModels, fetchClaudeModels, fetchCodexModels } from './models/fetch'
import { createHours } from './hours'
import { AGENT_PREFERRED_KEY, installedAgents } from '../shared/agents'
import { parseSchedule, SCHEDULE_KEY } from '../shared/schedule'
import { sessionRefKey } from '../shared/board'
import { recordWait } from './store/agentTurns'
import { claudeMovedOn } from './approvals/claudeMovedOn'
import { ApprovalServer } from './approvals/server'
import { createManagedRuntime } from './agents/runtime'
import { createSessionDeps } from './sessionRuntime'
import { sessionCompletion } from './sessionCompletion'
import { bindSessionTools } from './sessionTools/bind'
import { createUpdateAccess, type UpdateAccess } from './updateAccess'
import { SessionToolsServer } from './sessionTools/server'
import { ShiftRunner } from './shifts/runner'
import { TurnWaits } from './sessionTools/waits'
import { writeApprovalSignal } from './approvals/signal'
import { approvalEvents, shownInThread } from './approvals/wiring'
import { RenamePush } from './rename/push'
import { applyApprovalHook, setApprovalHook, approvalHookPaths, everyHooksFile, managesUserHooks, type ApprovalHookPaths } from './hooks/approvalHook'
import { claudeSettingsPath } from './hooks/claudeSettings'
import { userProcesses } from './detached'
import { removeLeftoverScripts } from './hooks/leftoverScripts'
import { applyTicketStates, openTickets } from './store/tickets'
import { TicketRefresher } from './tickets/refresh'
import { GitProgressPoller } from './git/progress'
import { checkGuardedRoot, FolderGrants, macOSBlocks } from './folderGrant'
import { forgetGitProgress, gitProbeFolders, markGitGone, pruneGitProgress, storedGit, writeGitProgress } from './store/gitProgress'
import { WorkFolderFollower } from './git/workFolders'
import { followedSessions, pruneWorkFolders, setWorkFolder } from './store/workFolders'
import { relabelKinds } from './foryou/relabel'
import { HousekeeperJobs, type HousekeeperSource, housekeeperFromSettings } from './housekeeper-jobs'
import { removeEmptyScratchProjects, userMcpAllowRules } from './housekeeping/claude'
import { PendingConversations, sweepConversations } from './housekeeping/gemini'
import { removeStaleScratchFolders } from './housekeeping/types'
import { allCleanup, QuitTeardown } from './quitTeardown'
import { offUnlessOn } from '../shared/onOff'
import { REMOTE_CONTROL_KEYS, REMOTE_CONTROL_PROVIDERS, type RemoteControlProvider, type RemoteControlStatus } from '../shared/remoteControl'
import { CodexRemoteControl } from './providers/codex/remoteControl'
import { startCheckSweep } from './checkSweep'
import { broadcast, firstThreadOutput, forgetThreadUpdates, notifyTodos, onBroadcast, registerIpc, registerModelsIpc, registerNotificationsIpc, registerUpdateIpc, registerUsageIpc, visibilityOnSetting } from './ipc'
import { Notifications, releaseNotesFile, releaseNotesLoader } from './notifications'
import { boardRows } from './outside/file'
import { relinkedRows, rowChanges } from './rowChanges'
import type { SessionRef } from './store/scans'
import { boardProjection } from './boardProjection'
import { codexBinPath } from './providers/codex/binary'
import { isExecutable } from './providers/common'
import { claudeCloudStanding } from './standing/claudeCloud'
import { claudeDesktopStanding } from './standing/claudeDesktop'
import { codexAppDbFiles, codexAppStanding } from './standing/codexApp'
import { codexCloudStanding } from './standing/codexCloud'
import { chatgptSitesReader, parseSavedChatgptSites } from './sites/chatgptSites'
import { claudeArtifactsReader } from './sites/claudeArtifacts'
import { sessionOfIn, sitesHub, type SitesHub } from './sites/index'
import { claudeConnector } from './plugins/managedReads'
import { claudeSession } from './sites/mcp/claude'
import { codexSession } from './sites/mcp/codex'
import { parseSavedCollections, siteCollectionsReader } from './sites/mcp/reader'
import { siteStore } from './sites/saved'
import { invalidateAfterScan, STANDING_WATCH_MS, standingHub, type StandingHub } from './standing/index'
import { watchFiles } from './watchFiles'
import { runRetention } from './retention'
import { NeedsYouNotices, turnNotices, UPDATE_SHOWN_KEY, updateNotices } from './attention'
import { DeepLinks, linkInArgv, resolveLink } from './deepLink'
import { Reminders } from './reminders'
import { listedNotices, nativeNotices } from './notices'
import { ORBIT_SCHEME, parseOrbitUrl } from '../shared/orbitLinks'
import { Updater } from './updater'
import { NAVIGATE_PENDING_CHANNEL, settingsPlace } from '../shared/navigate'
import { runOfTerminalKey } from '../shared/terminal'
import { wireContextMenu } from './contextMenu'
import { guardWebContents, isOrbitPage, onAppReload, setOrbitPage } from './navigation'
import { APP_ORIGIN, APP_PAGE_URL, APP_SCHEME, serveAppScheme } from './appScheme'
import { carriedMarker, carryOnce, carryToAppScheme } from './pageStorage'
import { guardPermissions } from './permissions'
import type { ClaudeLiveness } from './outside/liveness'
import { liveReplies } from './outside/liveReplies'
import { claudeSource } from './outside/sources/claude'
import { codexSource, codexSubagentSpans } from './outside/sources/codex'
import { geminiSource } from './outside/sources/gemini'
import type { AppState } from './outside/sources/types'
import { SessionWatcher } from './outside/watcher'
import { setBackgroundAccess } from './backgroundAccess'
import { approvalSocketPath, claudeSignalsDir, orbitHome, themesDir } from './paths'
import { HeldReplies, recordPathOf, SessionWatches } from './sessions'
import { commandCatalog, endsWithOrbitCount } from './wiring'
import { skillInjector } from './skills/catalog'
import { stoppableByKey } from './serial'
import { adoptTerminalEnv, ShellRuns } from './shell'
import { registerTerminalIpc, sendTerminalData } from './terminal/ipc'
import { TerminalManager } from './terminal/manager'
import { SessionTerminals } from './terminal/sessionTerminals'
import { terminalWorks } from './terminal/smoke'
import { forkTerminalHost } from './terminal/utilityHost'
import { instanceLock, isLockRetry, launchInOrder, LOCK_RETRY_DATA, LOCK_RETRY_MS, rendererDevUrl } from './launch'
import { ClaudeAdapter } from './providers/claude/adapter'
import { pendingClaudeJobs } from './providers/claude/history'
import { onSessionLinksMoved } from './store/linkedWork'
import { onCoveredRow, ownRecord } from './store/external'
import { claudeChildEnv, installedClaudeBin } from './providers/claude/binary'
import { CodexAdapter } from './providers/codex/adapter'
import { createKeychain, keychainService } from './openrouter/keychain'
import { createOpenRouter } from './openrouter/service'
import { QUIT_LET_GO_MS, QUIT_MS, type ProviderAdapter } from './providers/types'
import { DotAdapter } from './providers/dot/adapter'
import { dotSource } from './providers/dot/source'
import { looksForDot, wireDot } from './dot/wiring'
import { CopilotAdapter } from './providers/copilot/adapter'
import { copilotSource } from './outside/sources/copilot'
import { GeminiAdapter } from './providers/gemini/adapter'
import { resolveGeminiBin } from './providers/gemini/binary'
import { afterCommit, openOrbitDb } from './store/db'
import { prepareMessageIndex, resumeMessageIndex } from './store/messageIndex'
import { ensureSessionIndex } from './store/sessionIndex'
import { rewatchCodexTurns, stopCodexWatcher } from './providers/codex/watcher'
import { setKeeperLaunch } from './keeper/client'
import { orbitKeeperLaunch } from './keeper/mode'
import { dotRunOf, drivenActiveCount, drivenNow, getRun, keeperStateStore, lastUserTurn, listEventsForRun, listOpenPendingForRun, reportsToAgent, storedItemIds } from './store/runs'
import { QuitGuard, quitChoiceAt, quitDialog, restartDialog } from './quitGuard'
import { getSetting, onSendingNotice, setSetting } from './store/settings'
import { DOT_COLORS, DOT_POINTS, dotBitmap } from './menuBar/dots'
import { ATTENTION_ICON, type MenuBarIconImages, NEWS_ICON, PLAIN_ICON } from './menuBar/icons'
import { MenuBar, type MenuBarActions, type MenuBarDeps, type MenuDots, menuState } from './menuBar/menuBar'
import { tellTitleChanges } from './store/sessionTitles'
import { analyzedOnly, combineHooks, letRunsGo, markQuit, RunSupervisor } from './supervisor'
import { readHistoryCapped } from './recovery'
import { throttle, throttleChanges } from './throttle'
import { acceptancePaths, pluginAcceptanceTransport } from './plugins/acceptanceMode'
import { GitHubPlugins } from './plugins/github'
import { PluginUpdates } from './plugins/updates'
import { pluginUpdateTitle } from '../shared/notifications'
import { PluginInstaller } from './plugins/install'
import { registerPluginIpc } from './plugins/ipc'
import { PLUGIN_SCHEME } from './plugins/protocol'
import { invalidatePluginViews } from './plugins/runtime'
import { linearPlugin } from '../shared/plugins/catalog'
import { officialPluginState } from './plugins/discovery'
import { PluginStore } from './store/plugins'
import { smokePluginView } from './plugins/smoke'
import { pluginKey } from '../shared/plugins/install'
import { pluginCardEvents, pluginCardRows } from './plugins/cardUpdates'
import { registerPluginSurfaces } from './plugins/surface'
import { getExternalSession } from './store/external'
import { waitAtMost } from './timeout'
import { registerTrustedRenderer, sendToTrustedRenderer, trustedHandle } from './trustedIpc'
import { registerVoiceIpc, sendVoice } from './voice/ipc'
import { CodexLiveVoice } from './voice/live'
import { appSpeechBinary, DeviceSpeech } from './voice/speech'

// Run keepers and the Codex watcher start as a keeper mode of this binary (./keeper/mode), so what they run keeps
// Orbit's privacy grants.
setKeeperLaunch(orbitKeeperLaunch({ execPath: process.execPath, packaged: app.isPackaged, appPath: app.getAppPath() }))

const SMOKE = process.env['ORBIT_SMOKE'] === '1'
const acceptanceRoot = process.env['ORBIT_PLUGIN_ACCEPTANCE_ROOT']
const pluginAcceptance = acceptanceRoot ? acceptancePaths(acceptanceRoot) : null
if (pluginAcceptance) {
  process.env['ORBIT_HOME'] = pluginAcceptance.data
  app.setPath('userData', pluginAcceptance.electron)
}
/** A 1x1 PNG the smoke check loads through orbit-file:. */
const SMOKE_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
/** Only a launch on the real data root manages the providers' approval hooks; read before smoke sets its temp ORBIT_HOME. */
const MANAGES_USER_HOOKS = managesUserHooks(process.env)
/** Run changes within this window reach the renderer as one broadcast. */
const RUN_BROADCAST_MS = 75
/**
 * Scan passes that changed only costs reach the renderer as one broadcast per this window: a working agent adds tokens
 * every pass, so a cost the hover shows may lag this much.
 */
const COST_BROADCAST_MS = 5_000
// Smoke runs against a temp ORBIT_HOME so it never touches real data, and keeps Electron's profile (the page's storage
// among it) in a folder of its own there.
if (SMOKE) {
  process.env['ORBIT_HOME'] = mkdtempSync(join(tmpdir(), 'orbit-smoke-'))
  app.setPath('userData', join(process.env['ORBIT_HOME'], 'electron'))
}
// One Orbit on the real data root, dev or packaged (see instanceLock): a second launch hands its link (or just the
// focus) to the first and quits before it opens anything; a dev launch asks again for a moment first, while
// electron-vite's hot restart stops the old one. Smoke and ORBIT_HOME launches take no lock.
const ownLock = instanceLock(MANAGES_USER_HOOKS, {
  request: (retry) => app.requestSingleInstanceLock(retry ? LOCK_RETRY_DATA : undefined),
  retryMs: app.isPackaged ? 0 : LOCK_RETRY_MS,
  log: (message) => console.warn(message),
})
void ownLock.then((mine) => mine || app.exit(0))
// An app opened from Finder or the Dock has launchd's minimal environment, and a dev launch's may not be the
// terminal's either: every launch on the real data root reads the terminal's once the lock is its own, alongside
// Electron's start. The window opens meanwhile; everything that reads config from process.env (CLAUDE_CONFIG_DIR,
// CODEX_HOME, PATH, ...) starts only once this settles, and IPC calls wait for it (launchInOrder; registerIpc's early
// channels aside). Smoke and ORBIT_HOME launches (tests, started from a terminal, which already gave them its
// environment) skip the shell read, so nothing waits.
const envAdopted = MANAGES_USER_HOOKS ? ownLock.then((mine) => (mine ? adoptTerminalEnv() : undefined)) : Promise.resolve()
// Saved attached images, and local images an agent's message links to, load in the renderer from their own schemes,
// registered before ready as standard, secure origins (so the page's CSP can allow them by name); their handlers are
// set once the app is ready.
// The packaged page loads from Orbit's own scheme (./appScheme), standard and secure too: a real origin of its own,
// with local storage and the secure context the voice worklet needs.
protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true } },
  { scheme: PLUGIN_SCHEME, privileges: { standard: true, secure: true } },
  { scheme: ATTACHMENT_SCHEME, privileges: { standard: true, secure: true } },
  { scheme: LOCAL_IMAGE_SCHEME, privileges: { standard: true, secure: true } },
])

let db: DatabaseSync
let claude: ClaudeAdapter | undefined
let codex: CodexAdapter | undefined
let copilot: CopilotAdapter | undefined
let gemini: GeminiAdapter | undefined
/** This Mac's one Codex phone connection, on Orbit's own app-server (Settings > Providers > Phone). */
let codexRemote: CodexRemoteControl | undefined
/** A provider's phone connection, as Settings > Providers > Phone drives it: its setting in, its status out. */
interface RemoteControlTarget {
  set(on: boolean): void | Promise<void>
  status(): RemoteControlStatus
}
let liveVoice: CodexLiveVoice | undefined
let speech: DeviceSpeech | undefined
let jobs: HousekeeperJobs | undefined
/** Every housekeeper made for jobs, the watcher and the ticket refresher. */
let housekeepers: HousekeeperSource | undefined
let watcher: SessionWatcher | undefined
let ticketRefresher: TicketRefresher | undefined
/** The Agents tab's hub, and the watch on the Codex app's database; both end with Orbit. */
let standing: StandingHub | undefined
let sites: SitesHub | undefined
let stopStandingWatch: (() => void) | undefined
let gitProgress: GitProgressPoller | undefined
let liveness: ClaudeLiveness | undefined
/** Ends this process's window as a poster of replies into live sessions (on quit). */
let closeReplies: (() => void) | undefined
let forYouRunner: ForYouRunner | undefined
let runSupervisor: RunSupervisor | undefined
let shiftRunner: ShiftRunner | undefined
let watches: SessionWatches | undefined
/** Whether a thread view has session `key` open now: what approvals and Needs you notices take as on screen. */
const watching = (key: string): boolean => watches?.watching(key) ?? false
let approvals: ApprovalServer | undefined
let sessionTools: SessionToolsServer | undefined
let sideSessionWaits: TurnWaits | undefined
let shellRuns: ShellRuns | undefined
let menuBar: MenuBar | undefined
let mobile: ReturnType<typeof mobileMenu> | undefined
/**
 * Agent installs and Claude Code's sign-in and status reads (each stoppable): a quit kills what still runs and waits,
 * bounded, for its cleanup.
 */
const agentRuns = stoppableByKey<string>()
/** The sessions' terminal panels' terminals, each a pty in the terminal host (a utility process). */
let terminals: TerminalManager | undefined
let sessionTerminals: SessionTerminals | undefined
/** Session renames pushed from Orbit to the provider apps. */
let renames: RenamePush | undefined
/** The packaged app's updates, once its updater has loaded. */
let updateAccess: UpdateAccess<Updater> | undefined
const updater = () => updateAccess?.current()
/**
 * The launch's stop of the Codex watcher a quit left; unset until the launch gets there. A quit lets Codex runs go only
 * once it settled, and a launch that fails after it starts the watcher again.
 */
let watcherStopped: Promise<void> | undefined
let usage: UsageService | undefined
let models: ModelService | undefined
let stopCodexLimits: (() => void) | undefined
/** The ChatGPT dot (experimental): its lookup, its sync and its sign-in reads end with Orbit. */
let dotWiring: ReturnType<typeof wireDot> | undefined
/** Stops the dot hearing Orbit's broadcasts (its updates, its Agents entry), when Orbit quits. */
let stopDotListening: (() => void) | undefined
/** Reloads the board's rows on a todos change, and the six-hourly sweep of stale checks: both end with Orbit. */
let stopTodoRows: (() => void) | undefined
let stopCheckSweep: (() => void) | undefined
let stopReminders: (() => void) | undefined
let stopManagedRuns: (() => void) | undefined

/**
 * One session's open approvals changed: its thread views re-read and the board shows it once. A session Orbit has
 * not listed yet is scanned for at once, so the request never waits unseen.
 */
function approvalsChanged(provider: Provider, sessionId: string): void {
  const waiting = approvals?.waiting(provider, sessionId) ?? false
  recordWait(db, sessionRefKey(provider, sessionId), 'approval', waiting)
  const { events, unlisted } = approvalEvents(db, provider, sessionId)
  for (const e of events) broadcast(e)
  if (unlisted && waiting) void watcher?.scan()
}
/** The quit's last stage: cleanup gets up to 3 s (see ./quitTeardown). */
const teardown = new QuitTeardown({
  closeWindows: () => {
    // Destroyed windows never emit close, so each one's place is saved here for the next launch.
    for (const win of BrowserWindow.getAllWindows()) {
      savePlace(db, win)
      win.destroy()
    }
  },
  quit: () => app.quit(),
  deadlineMs: 3_000,
})
/** The launch check has settled last time's runs; only then are active runs live turns. */
let runsSettled = false
/** The providers whose turns end with Orbit: those whose adapter cannot take a run back at launch (no reattach). */
let endingWithOrbit: Provider[] = []

const quitWorkCount = (providers: readonly Provider[]): number =>
  endsWithOrbitCount({ turns: runsSettled ? drivenActiveCount(db, providers) : 0, forYou: forYouRunner, shells: shellRuns, terminals, supervisor: runSupervisor })

/** Connector restarts wait even for turns that could survive an ordinary quit, including the requester. */
const restartBusy = (): boolean =>
  !runsSettled || agentRuns.busy || !!(liveVoice?.busy || speech?.busy || sessionTerminals?.busy || shiftRunner?.busy ||
    terminals?.hasRunningTerminal() || runSupervisor?.hasPendingOperations) || quitWorkCount(PROVIDERS) > 0

/**
 * Holds Cmd+Q while background tasks that end with Orbit run: Tasks batches, shell commands and the turns of providers
 * whose runs end with Orbit (see ./quitGuard), then while the quit is prepared (prepareQuit).
 */
const quitGuard = new QuitGuard({
  probe: () => terminals?.hasRunningTerminal() ? terminals.probe() : undefined,
  // Until the launch check settles last time's runs, none is live: a run left running by a crash is not a turn.
  activeTurns: () => quitWorkCount(endingWithOrbit),
  ask: async (n) => {
    const win = BrowserWindow.getFocusedWindow()
    const { response } = await (win ? dialog.showMessageBox(win, quitDialog(n)) : dialog.showMessageBox(quitDialog(n)))
    return quitChoiceAt(response)
  },
  hide: () => app.hide(),
  // Hide, or coming back to Orbit, drops the quit: a later ordinary quit (the Dock's) does not restart into the update
  // (it still installs on quit).
  quitDropped: () => updater()?.cancelRestart(),
  // Deferred: a quit-when-idle quits from the supervisor's turn-end hook, which must finish before teardown runs. A
  // held restart into an update goes ahead as that restart (before-quit, installOnQuit).
  quit: () => setImmediate(() => app.quit()),
  prepare: prepareQuit,
})

/** Smoke check: the built app has migrated the database in the temp ORBIT_HOME. */
function smokeDb(): boolean {
  const row = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('runs','events','pending_requests','settings')").get() as { n: number }
  return row.n === 4
}

/** The built renderer: the only folder Orbit's scheme serves. */
const rendererDir = join(__dirname, '../renderer')
const devUrl = rendererDevUrl(app.isPackaged, process.env)
const appUrl = devUrl ?? APP_PAGE_URL
setOrbitPage(appUrl)
// Every web contents, the window's and any made later, keeps to Orbit's page and opens no window or webview.
app.on('web-contents-created', (_event, contents) => guardWebContents(contents))

let pluginUpdates: PluginUpdates | undefined

const pendingPluginReads = new Set<() => void>()

let resumeMessages: (() => void) | undefined
function resumeReads(): void {
  resumeMessages?.()
  for (const wake of pendingPluginReads) wake()
  if (!SMOKE && !pluginAcceptance) pluginUpdates?.resume()
  usage?.resume()
  ticketRefresher?.resume()
}

let storageCarried: Promise<void> | undefined

/**
 * Settles once the page's local storage is carried from the file: origin older builds loaded the page from to Orbit's
 * scheme (./pageStorage), at the first launch that loads it there; the window loads the page after. It never rejects:
 * a carry that fails is logged and the page loads anyway. A dev launch loads the dev server, whose origin never changed.
 */
function pageStorageCarried(): Promise<void> {
  const userData = app.getPath('userData')
  const log = (message: string): void => console.log(message)
  // Only a launch whose Electron profile is its own carries: on the real data root, a smoke run (its own profile) or
  // one given its own --user-data-dir. A check on a temp ORBIT_HOME shares the real profile, and must not mark it done.
  const ownsProfile = MANAGES_USER_HOOKS || SMOKE || app.commandLine.hasSwitch('user-data-dir')
  storageCarried ??= devUrl || !ownsProfile ? Promise.resolve() : carryOnce(userData, (last) => carryToAppScheme(rendererDir, userData, last, log), log)
  return storageCarried
}

function createWindow(): void {
  // Where the window was last (size, position, maximized or full screen), unless that is on no display now.
  const place = savedPlace(db)
  const win = new BrowserWindow({
    ...(place?.bounds ?? DEFAULT_SIZE),
    // Set only when restoring full screen: an explicit false turns off macOS's full screen button.
    ...(place?.fullScreen && { fullscreen: true }),
    title: 'Orbit',
    // The page background as the renderer last drew it (its color theme), painted before the page loads.
    backgroundColor: savedGround(db).background,
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      additionalArguments: app.isPackaged && app.isInApplicationsFolder() ? ['--orbit-in-applications'] : [],
      contextIsolation: true,
      sandbox: true,
    },
  })

  // The page went away: a reload, a crashed renderer or a closed window (on macOS closing it leaves the app running).
  // None of these runs the page's cleanup, so main ends what the page left behind: live voice, every open dictation, and
  // the thread views' watches, after which approvals no longer count those sessions as on screen. A reloaded page
  // watches the threads it shows again as they mount.
  const contents = win.webContents
  const pageGone = (): void => {
    forgetThreadUpdates(contents)
    terminals?.hideAll()
    void liveVoice?.stopAll()
    speech?.cancelAll()
    watches?.closeAll()
    approvals?.recheckHolds()
  }
  win.webContents.on('render-process-gone', pageGone)
  win.on('closed', pageGone)
  win.on('show', resumeReads)
  win.on('restore', resumeReads)
  if (place?.maximized) win.maximize()
  // A launch right after quitting from full screen (an update's restart) can open windowed while macOS still removes
  // the last full screen Space (measured 2026-12-04: 1 in 4 such restarts). Once the page has loaded it is asked again,
  // which brought back 4 of the 5 windowed restarts in a run of 12; the fifth reported full screen at load, then was not.
  if (place?.fullScreen) {
    win.webContents.once('did-finish-load', () => {
      if (win.isFullScreen()) return
      console.log('[window] opened windowed instead of full screen, entering full screen now')
      win.setFullScreen(true)
    })
  }
  keepPlace(db, win)

  registerTrustedRenderer(win.webContents)
  onAppReload(win.webContents, pageGone)
  wireContextMenu(win, {
    appUrl,
    clipboardHasContent: async () => (await clipboard.read()).some((item) => item.types.length > 0),
    writeText: (text) => void clipboard.writeText(text).catch(() => {}),
    popup: (template, options) => Menu.buildFromTemplate(template).popup(options),
  })
  // The exact URL isOrbitPage trusts, once the page's saved entries are on its origin (pageStorageCarried).
  void pageStorageCarried().then(() => {
    if (win.isDestroyed()) return
    console.log(`[orbit] loading ${appUrl}`)
    void win.loadURL(appUrl)
  })

  if (SMOKE) {
    // Smoke ends from the page's load, so a page that never loads would leave it running for good. Its renderer ending
    // (one killed at launch, say, for a signature or entitlement it was refused) or its load failing ends the launch at
    // once, saying why: a check that waits on the process (scripts/launch-check.mjs) never waits on a clock. A helper
    // that ends (a GPU process Chromium restarts or falls back from) is named, not failed.
    const smokeFailed = (check: string, why: string): void => {
      console.error(`[orbit] smoke: ${why}`)
      console.log(`ORBIT_SMOKE ${check}=fail`)
      app.exit(1)
    }
    win.webContents.once('render-process-gone', (_event, details) => smokeFailed('page', `the page's process ended (${details.reason}, exit ${details.exitCode})`))
    win.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      // -3 is ERR_ABORTED: a navigation replaced by another, not a failure.
      if (isMainFrame && code !== -3) smokeFailed('load', `the page did not load (${description}, ${code}): ${url}`)
    })
    app.on('child-process-gone', (_event, details) => console.error(`[orbit] smoke: the ${details.type} process ended (${details.reason}, exit ${details.exitCode})`))
    win.webContents.once('did-finish-load', () => {
      void win.webContents.executeJavaScript('typeof window.orbit').then(async (kind: string) => {
        console.log(`ORBIT_SMOKE preload=${kind}`)
        let dbOk = false
        try {
          dbOk = smokeDb()
        } catch (err) {
          console.error(err)
        }
        console.log(`ORBIT_SMOKE db=${dbOk ? 'ok' : 'fail'}`)
        // The outside sessions list is an early channel, so the check waits for the launch first: it passes only when the
        // start ran to its end.
        let ipcOk = false
        try {
          ipcOk =
            (await win.webContents.executeJavaScript('window.orbit.launched().then(() => Promise.all([window.orbit.outside.list(), window.orbit.mobile.status()])).then(([rows, mobile]) => Array.isArray(rows) && mobile.state === "unavailable")')) === true
        } catch (err) {
          console.error(err)
        }
        console.log(`ORBIT_SMOKE ipc=${ipcOk ? 'ok' : 'fail'}`)
        // The renderer mounted its navigation tabs against the real bridge (polls up to 5s).
        let uiOk = false
        try {
          uiOk =
            (await win.webContents.executeJavaScript(
              `new Promise((resolve) => { let n = 0; const t = setInterval(() => { const ok = !!document.querySelector('[role="tablist"][aria-label="Navigation"] [role="tab"]'); if (ok || ++n > 50) { clearInterval(t); resolve(ok) } }, 100) })`,
            )) === true
        } catch (err) {
          console.error(err)
        }
        console.log(`ORBIT_SMOKE ui=${uiOk ? 'ok' : 'fail'}`)
        // An agent's local image loads in the page: main serves it on orbit-file: and the page's CSP lets it in.
        let imageOk = false
        const png = join(tmpdir(), `orbit-smoke-${process.pid}.png`)
        try {
          writeFileSync(png, Buffer.from(SMOKE_PNG, 'base64'))
          imageOk =
            (await win.webContents.executeJavaScript(
              `new Promise((resolve) => { const i = new Image(); i.onload = () => resolve(i.naturalWidth === 1); i.onerror = () => resolve(false); i.src = ${JSON.stringify(localImageUrl(png, null))} })`,
            )) === true
        } catch (err) {
          console.error(err)
        } finally {
          rmSync(png, { force: true })
        }
        console.log(`ORBIT_SMOKE image=${imageOk ? 'ok' : 'fail'}`)
        // Everything the page loads from Orbit's scheme loads under its CSP: its stylesheets and fonts, every script
        // chunk (the terminal's lazily loaded one among them) and the voice worklet.
        let assetsOk = false
        try {
          const assets = readdirSync(join(rendererDir, 'assets')).filter((name) => name.endsWith('.js'))
          const worklets = assets.filter((name) => name.includes('.worklet'))
          const chunks = assets.filter((name) => !worklets.includes(name))
          assetsOk =
            (await win.webContents.executeJavaScript(
              `(async () => {
                const at = (name) => new URL('assets/' + name, location.href).href
                await Promise.all(${JSON.stringify(chunks)}.map((name) => import(at(name))))
                const audio = new AudioContext()
                try { for (const name of ${JSON.stringify(worklets)}) await audio.audioWorklet.addModule(at(name)) } finally { await audio.close() }
                const fonts = [...document.fonts]
                await Promise.all(fonts.map((font) => font.load()))
                const sheets = [...document.styleSheets]
                return sheets.length > 0 && sheets.every((sheet) => sheet.cssRules.length > 0) && fonts.length > 0 && fonts.every((font) => font.status === 'loaded')
              })()`,
            )) === true && chunks.some((name) => name.startsWith('TerminalPanelContent')) && worklets.length > 0
        } catch (err) {
          console.error(err)
        }
        console.log(`ORBIT_SMOKE assets=${assetsOk ? 'ok' : 'fail'}`)
        // The page keeps local storage on its own origin, and its saved entries were carried there (pageStorage).
        let storageOk = false
        try {
          storageOk =
            (await win.webContents.executeJavaScript(
              `(() => { localStorage.setItem('orbit.smoke', '1'); const ok = localStorage.getItem('orbit.smoke') === '1'; localStorage.removeItem('orbit.smoke'); return ok && location.origin === ${JSON.stringify(APP_ORIGIN)} })()`,
            )) === true && readFileSync(carriedMarker(app.getPath('userData')), 'utf8').startsWith('carried')
        } catch (err) {
          console.error(err)
        }
        console.log(`ORBIT_SMOKE storage=${storageOk ? 'ok' : 'fail'}`)
        // A shell runs in a pty in the terminal host (the utility process and node-pty as this build ships them).
        let terminalOk = false
        try {
          if (terminals) {
            terminalOk = await terminalWorks(terminals, tmpdir())
            await terminals.dispose()
          }
        } catch (err) {
          console.error(err)
        }
        console.log(`ORBIT_SMOKE terminal=${terminalOk ? 'ok' : 'fail'}`)
        const pluginFixture = process.env['ORBIT_SMOKE_PLUGIN_ENTRY']
        let pluginOk = true
        if (pluginFixture) {
          pluginOk = await smokePluginView(win, pluginFixture).catch((error: unknown) => {
            console.error(`[orbit] plugin smoke: ${errorMessage(error)}`)
            return false
          })
          console.log(`ORBIT_SMOKE plugin=${pluginOk ? 'ok' : 'fail'}`)
        }
        // app.exit skips the quit path, so the Codex adapter closes here: it waits for a connection still being made
        // (the launch's scans start Orbit's app-server lazily) and stops the server, detached and otherwise left
        // running on the smoke's temp home, starting no watcher.
        await codex?.closeForSmoke().catch((err: unknown) => console.error(`[orbit] smoke could not stop codex: ${errorMessage(err)}`))
        app.exit(kind === 'object' && dbOk && ipcOk && uiOk && imageOk && assetsOk && storageOk && terminalOk && pluginOk ? 0 : 1)
      })
    })
  }
}

/**
 * Opens Orbit, synchronously (launchInOrder runs it before any link opens and before the terminal's environment is
 * in): the store, the services (built only: no constructor reads config from process.env, looks up or starts a CLI),
 * IPC, whose calls wait for `ready` (registerIpc's early channels aside: they read only what is opened here), the window
 * and the Dock handler. Returns the start launchInOrder runs once the environment is in: everything that reads it.
 */
function openOrbit(ready: Promise<void>): () => Promise<void> {
  guardPermissions(session.defaultSession)
  protocol.handle(APP_SCHEME, serveAppScheme(rendererDir))
  protocol.handle(ATTACHMENT_SCHEME, serveAttachment)
  db = openOrbitDb()
  // No hook or relay survives its owner. An orphaned wait can still bound its original turn.
  db.exec("UPDATE agent_waits SET source='ended:' || source WHERE ended_at IS NULL AND source IN ('approval','side')")
  const transport = pluginAcceptance && process.env['ORBIT_PLUGIN_ACCEPTANCE_FIXTURES'] === '1'
    ? pluginAcceptanceTransport(pluginAcceptance.root)
    : undefined
  let invalidateSurfaceData: ((key: string) => void) | undefined
  const pluginStore = new PluginStore(db, join(orbitHome(), 'plugins'))
  const github = new GitHubPlugins(transport)
  const plugins = new PluginInstaller(pluginStore, github, (source) => {
    pluginUpdates?.installationChanged(pluginKey(source))
    invalidatePluginViews(source)
    invalidateSurfaceData?.(pluginKey(source))
    broadcast({ kind: 'plugins', source: pluginKey(source) })
  })

  // A first run starts on the Mac's light or dark; native scrollbars, menus and controls follow the color theme's.
  startThemes(db)
  // Theme files added, edited or removed show up live.
  try {
    watchThemes(themesDir(), () => broadcast({ kind: 'themes' }))
  } catch (err) {
    console.warn(`[themes] ${themesDir()} not watched, theme file edits need a restart: ${errorMessage(err)}`)
  }
  ensureSessionIndex(db, homedir())
  prepareMessageIndex(db)
  // Where the approval hooks live (CLAUDE_CONFIG_DIR, CODEX_HOME): set by the start, from the terminal's environment.
  let hookPaths: ApprovalHookPaths | null = null
  // Only a launch on the real data root manages the approval hooks; every test, smoke and acceptance launch overrides
  // ORBIT_HOME. The forwarders' other end: tool approvals of sessions Orbit does not drive, held until Chad answers in
  // the thread view, the session moves on in its own app, or the forwarder's wait ends. A session Orbit drives is left
  // to its run's own approval flow at once; a Codex thread is held only while Chad can see it in Orbit. It listens now,
  // before the terminal's environment is in: its socket is under ORBIT_HOME, which that environment never changes.
  if (MANAGES_USER_HOOKS) {
    approvals = new ApprovalServer({
      home: homedir(),
      drivenByOrbit: (provider, sessionId) => runSupervisor?.drivesSession(provider, sessionId) ?? drivenNow(db, provider, sessionId),
      holdsCodex: (sessionId) =>
        BrowserWindow.getFocusedWindow() !== null || shownInThread(db, watching, 'codex', sessionId),
      movedOn: (request) => claudeMovedOn(request),
      // A Claude session waiting on Chad: recorded as its marker (read now and at launch), then the board updates.
      onNotify: (notify) =>
        void writeApprovalSignal(claudeSignalsDir(), notify, Date.now()).then(
          () => watcher?.scan(),
          (err: unknown) => console.warn(`[orbit] could not record a session waiting on you: ${errorMessage(err)}`),
        ),
      // The one rename Orbit posted into a Claude session is allowed unseen, once; every other request shows.
      autoAllow: (request) => renames?.autoAllow(request) ?? false,
      onChange: approvalsChanged,
    })
    void approvals.listen(approvalSocketPath()).catch((err: unknown) => console.error(`[orbit] could not open the approval socket: ${errorMessage(err)}`))
  }
  // The other end of every run's `orbit` MCP server (start and list side sessions); the start waits for it before any
  // run is taken back, and runs get the server only while it listens. Its tools are bound once the sessions are
  // (registerIpc).
  const tools = new SessionToolsServer({ version: app.getVersion() })
  sessionTools = tools
  const toolsOpen = tools.open()
  // Adapters spawn their CLIs lazily: on the first run, or in the start when reconcile takes a run back or reads its
  // history (Codex through Orbit's app-server), so a launch with no run to reconcile (and smoke) starts no CLI. Each
  // kept Claude run's turn state is stored with the events of the line it follows, so a reattach handles each line
  // once; a Codex reattach reads the item ids Orbit already stored for the run, so each item lands once.
  // Each injects the skills only other providers read, less any named like one of its built-in commands (skillInjector).
  // OpenRouter's key (Keychain, else the shell's OPENROUTER_API_KEY) and spend, for Settings > Providers and the Codex
  // runs on its models. Whether a key is saved is read once, as the window first asks (its pickers); the spend only when
  // the band opens, after a save or a removal.
  const openRouter = createOpenRouter({
    keychain: createKeychain(keychainService(orbitHome())),
    onChange: () => broadcast({ kind: 'openrouter' }),
    readsUsage: () => readsUsage(process.env, SMOKE),
  })
  const mcpProgress = new McpProgress((runId) => broadcast({ kind: 'mcpProgress', runId }))
  const [claudeAdapter, codexAdapter, geminiAdapter] = [
    new ClaudeAdapter({
      mcpProgress,
      trackerRefused: (runId, operation) => {
        const ref = getRun(db, runId)?.nativeRef
        if (ref) recordTrackerRefusal(db, 'claude', ref, operation)
      },
      keeperState: keeperStateStore(db),
      injectSkills: skillInjector(db, 'claude'),
      onRemoteControlChange: () => broadcast({ kind: 'remoteControl', provider: 'claude' }),
    }),
    new CodexAdapter({
      mcpProgress,
      trackerRefused: (id, operation) => recordTrackerRefusal(db, 'codex', id, operation),
      trackerGuidance: (threadId, runId) => codexTrackerGuidance(db, threadId, runId),
      launchPending: (runId, caller) => supervisor.codexLaunchPending(runId, caller),
      storedItemIds: (runId) => storedItemIds(db, runId),
      lastUserTurn: (runId) => lastUserTurn(db, runId),
      injectSkills: skillInjector(db, 'codex'),
      // OpenRouter's models run as Codex threads given OpenRouter as their model provider, with the key Orbit has.
      route: (model) => openRouter.codexRoute(model),
    }),
    new GeminiAdapter({
      sessionToolsInstructions: () => tools.instructions(),
      trackerRefused: (id, operation) => recordTrackerRefusal(db, 'gemini', id, operation),
      injectSkills: skillInjector(db, 'gemini'),
    }),
  ]
  const copilotAdapter = new CopilotAdapter({
    mcpProgress, onModels: (found) => models?.copilotModels(found),
    onSessionClosed: (nativeRef, profile) => void watcher?.refreshCopilot(nativeRef, profile),
  })
  copilot = copilotAdapter
  claude = claudeAdapter
  codex = codexAdapter
  gemini = geminiAdapter
  // The ChatGPT dot (experimental): a provider with no CLI, reached through its room once the dot service finds it (below).
  // It is not among `adapters` below: nothing of it runs on this Mac, so nothing of it ends with Orbit.
  // Its confirmations an earlier launch left open are read back when its run attaches, and reconciled with ChatGPT.
  const dot = new DotAdapter({
    dataRoot: orbitHome(),
    openRequests: (runId) => listOpenPendingForRun(db, runId),
    // Only the dot's newest run on its room resumes onto it: an earlier one never takes its typing or confirmations.
    currentRun: (roomId) => dotRunOf(db, roomId)?.id ?? null,
  })
  // Phone access, off unless Chad turned it on: each Claude session connects to Remote Control on its own,
  // and Codex's one connection for this Mac rides Orbit's app-server, started only while the setting is on. Each
  // provider follows its stored setting from launch, and each change of it (onSetting, below).
  const codexRemoteControl = new CodexRemoteControl({ host: codexAdapter, onChange: () => broadcast({ kind: 'remoteControl', provider: 'codex' }) })
  codexRemote = codexRemoteControl
  const remotes: Record<RemoteControlProvider, RemoteControlTarget> = {
    claude: { set: (on) => claudeAdapter.setRemoteControl(on), status: () => claudeAdapter.remoteControlStatus() },
    codex: codexRemoteControl,
  }
  const applyRemote = (provider: RemoteControlProvider) => void remotes[provider].set(offUnlessOn(getSetting(db, REMOTE_CONTROL_KEYS[provider])))
  for (const provider of REMOTE_CONTROL_PROVIDERS) applyRemote(provider)
  const adapters: ProviderAdapter[] = [claudeAdapter, codexAdapter, geminiAdapter, copilotAdapter]
  endingWithOrbit = adapters.filter((a) => !a.reattach).map((a) => a.provider)
  // Which agent CLIs are installed: detected once the terminal's PATH is in (the start, below, and Check again, whose
  // IPC call waits for that environment). Every detection stores the one installed agent as preferred when there is
  // nothing to choose; until the first finishes, defaults read as before (Claude unless one is stored).
  const agents = createAgents(db)
  const routerAvailable = () => agents.installed('codex') && openRouter.hasKey()
  // Settles once the start's detection finished: until then a provider not hidden reads as there (providerShown), so
  // nothing the last Orbit held for a run or an outside session goes, or is recorded not sent, before it.
  let providersDetected!: () => void
  const providersKnown = new Promise<void>((resolve) => (providersDetected = resolve))
  // Each provider's usage, read from its own CLI: only installed providers Chad has not hidden (nothing before the first
  // detection), refreshed every five minutes and after a provider's turn ends; Codex also pushes its rate limits live.
  // The five-minute read skips while no window is in view; coming back to Orbit catches up (resume, on focus).
  const visibleProviders = (): CliProvider[] => {
    const detected = agents.current()
    return detected ? installedAgents(detected) : []
  }
  const inView = (): boolean => BrowserWindow.getAllWindows().some((w) => w.isVisible() && !w.isMinimized())
  async function waitForView(signal: AbortSignal) {
    while (!inView()) {
      signal.throwIfAborted()
      await new Promise<void>(resolve => {
        function wake() {
          pendingPluginReads.delete(wake)
          signal.removeEventListener('abort', wake)
          resolve()
        }
        pendingPluginReads.add(wake)
        signal.addEventListener('abort', wake, { once: true })
      })
    }
    signal.throwIfAborted()
  }
  const usageService = createUsageService({
    visible: visibleProviders,
    fetchers: {
      claude: (signal) => fetchClaudeUsage(signal),
      codex: (signal) => fetchCodexUsage(codexAdapter, signal),
      gemini: (signal) => fetchAgyUsage(signal),
      copilot: (signal) => fetchCopilotUsage(signal, copilotAdapter.profile),
    },
    onChange: () => broadcast({ kind: 'usage' }),
    active: inView,
  })
  usage = usageService
  stopCodexLimits = codexAdapter.onRateLimits((limits) => usageService.apply('codex', parseCodexRateLimits(limits)))
  // The models each provider's CLI lists for the account, for the pickers: loaded from the data root at once (so a run on
  // a discovered model resolves, and the window has every saved list, before any read and on a launch that reads
  // nothing), then for the same providers as usage read when usage starts if the saved lists are a day old, daily while
  // in view (resume, on focus), on Check again and on showing a provider.
  const modelService = createModelService({
    visible: visibleProviders,
    fetchers: {
      claude: (signal) => fetchClaudeModels(signal),
      codex: (signal) => fetchCodexModels(codexAdapter, signal),
      gemini: (signal) => fetchAgyModels(signal),
    },
    file: join(orbitHome(), 'models.json'),
    onChange: () => broadcast({ kind: 'models' }),
    active: inView,
  })
  models = modelService
  const hours = createHours({
    db,
    onCoverage: agentIds => broadcast({ kind: 'managed-coverage', agentIds }),
    discoverOutsideSessions: async () => {
      // Hiding a provider changes the controls, not which recorded work counts.
      const providers = (['claude', 'codex'] as const).filter(agents.installed)
      return (await watcher?.discoverForHours(new Set(providers))) ?? true
    },
    // A Codex last turn another process runs reads interrupted, and openElsewhere keeps it open. A
    // Codex session's background work is its sub-agent threads' turns, read from their own rollouts, listed by Codex's
    // app-server: when that listing fails the turns still count, and the session is read again (readAgain); with Codex
    // gone from this Mac there is nothing to list them by.
    readHistory: async (provider, nativeRef, since, through) => {
      const history = await supervisor.readHistory(provider, nativeRef, undefined, through)
      if (!history || provider !== 'codex' || !agents.installed('codex')) return history
      try {
        let incomplete = false
        const background = await codexSubagentSpans(codexAdapter, nativeRef, since, process.env, () => { incomplete = true })
        return { ...history, background, partial: incomplete }
      } catch {
        console.warn('[orbit] agent hours: incomplete sub-agent listing')
        return { ...history, readAgain: true }
      }
    },
  })
  // An attempt ending and its session changing share a batch, even if recovery only settled the attempt.
  const settledAgents = new Set<string>()
  // A run's change is one 'sessions' broadcast, throttled. It also looks again for thread records not found yet (a run
  // that just started writes its first).
  const directBoardChanges = new WeakSet<ChangeEvent>()
  const publishBoardBatch = (event: ChangeEvent) => {
    directBoardChanges.add(event)
    broadcast(event)
  }
  const { change: queueSessions, include: includeHeartbeat } = throttleChanges((runIds, heartbeatIds) => {
    // Folder grants can expose worktree badges across both lists, including aliases.
    if (!runIds) publishBoardBatch({ kind: 'outside', pairedWithSessions: true })
    const settledAgentIds = settledAgents.size ? [...settledAgents] : undefined
    settledAgents.clear()
    publishBoardBatch(runIds ? { kind: 'sessions', runIds, heartbeatIds, settledAgentIds } : { kind: 'sessions', settledAgentIds })
    watches?.refresh()
  }, RUN_BROADCAST_MS)
  function throttledSessions(runId?: string) {
    // A phone read can arrive before the renderer's trailing batch.
    board.changed({ kind: 'sessions', runIds: runId === undefined ? undefined : [runId] })
    queueSessions(runId)
  }
  onSessionLinksMoved(db, move => broadcast({ kind: 'sessionLinksMoved', ...move }))
  onCoveredRow(db, id => broadcast({ kind: 'outside', outsideIds: [id] }))
  const rowData = rowChanges(db, broadcast, throttledSessions, COST_BROADCAST_MS)
  // Todo and shift notifications do not identify every affected check or shift link across the two lists.
  // A check closed (by Tasks, a done session, age, or Chad from a card's checks chip) leaves its session's card: the
  // board rows reload with every todos change, at once for the first in a quiet spell and throttled through a burst.
  const throttledBoardRows = throttle(() => broadcast({ kind: 'outside', listOnly: true }), COST_BROADCAST_MS, { leading: true })
  stopTodoRows = onBroadcast((e) => {
    if (e.kind === 'todos') throttledBoardRows()
  })
  // Checks older than a week close at launch and every six hours after.
  stopCheckSweep = startCheckSweep(db, notifyTodos)
  // The guarded folders (~/Documents and the like) Orbit holds macOS's grant for: until Chad's own session or thread
  // view got into one, work Orbit does on its own (git progress, worktree badges, the composer's recent folders) leaves
  // it alone, so a launch never sets off a privacy prompt. A new grant reads what was held back at once, and starts a
  // shift item that waited for it.
  const folderGrants = new FolderGrants(db, homedir(), () => {
    gitProgress?.accessGranted().catch((err: unknown) => console.warn(`[orbit] git progress pass failed: ${errorMessage(err)}`))
    throttledSessions()
    shiftRunner?.pump().catch((err: unknown) => console.error(`[orbit] shifts could not start after a folder grant: ${errorMessage(err)}`))
  })
  setBackgroundAccess(
    (path) => folderGrants.mayTouch(path),
    () => folderGrants.allGranted(),
    () => folderGrants.heldBackRoots(),
  )
  // Whether macOS keeps Orbit out of a guarded root: one check per root, shared by the thread view and run starts.
  const folderChecks = macOSBlocks()
  // A thumbnail renders on its own, so it reads a guarded folder only once Orbit may (thumbnailMayTouch).
  const localImageDeps = {
    home: homedir(),
    mayTouch: thumbnailMayTouch(folderGrants, folderChecks, homedir()),
    lstat,
    readlink,
    readImage: readImageFile,
  }
  protocol.handle(LOCAL_IMAGE_SCHEME, (request) => serveLocalImage(request, localImageDeps))
  // After-turn housekeeping reads the backend setting per job: unset means the preferred agent, a backend found missing
  // runs on it too, and a later pick needs no restart.
  const housekeeper = housekeeperFromSettings(db, agents.current)
  housekeepers = housekeeper
  // The Shifts page hears a burst of changes (a run's items moving at once) as one read per broadcast window, the first at
  // once. A housekeeper judgment reaches it too: a done item whose session ends on a question shows as needing you.
  const throttledShifts = throttle(() => broadcast({ kind: 'shifts' }), RUN_BROADCAST_MS, { leading: true })
  const housekeeperJobs = new HousekeeperJobs(db, housekeeper, (runId) => {
    throttledSessions(runId)
    throttledShifts()
  })
  jobs = housekeeperJobs
  // Each completed turn of Orbit's own runs is queued for the Tasks session, read from the run's record through
  // the supervisor (bounded like a restart check); reads happen only after the supervisor exists.
  const forYou = forYouRunHooks(db, {
    readHistory: (provider, nativeRef, through) => supervisor.readHistory(provider, nativeRef, undefined, through),
    log: (message) => console.error(message),
  })
  // Sessions waiting on a side session's turn (wait on start_side_session and send_to_session, wait_for_session).
  const turnWaits = TurnWaits.forSupervisor(db, () => supervisor)
  sideSessionWaits = turnWaits
  // The composer's `/` menu (the supervisor is made next; the catalog asks it only once a menu opens).
  const commands = commandCatalog(db, { claude, codex, gemini, copilot, dot }, () => supervisor)
  // Shifts: queued work run as ordinary sessions, each in its own worktree, then checked by Orbit (shifts/runner.ts). A
  // change goes to the Shifts page and to the board rows, whose cards carry each session's shift link. Items start and
  // take their repair turn through the supervisor (made next). An item starts on its own model, else the shift model
  // from Settings > Shifts, else the Settings default. The Mac stays awake while a run has work under way, when Settings
  // > Shifts asks for it.
  // The sweep of old items waits on a first read of the sessions run outside Orbit: the session watcher's first scan after
  // which every provider has listed, or failed on two scans in a row (one not installed or signed out never lists, and
  // its sessions stay as an earlier launch last read them).
  let outsideScanned = (): void => {}
  const outsideRead = new Promise<void>((resolve) => {
    outsideScanned = resolve
  })
  const shiftsChanged = (): void => {
    throttledShifts()
    throttledBoardRows()
  }
  const shiftSettings = () => parseShiftSettings(getSetting(db, SHIFT_SETTINGS_KEY))
  const shifts = new ShiftRunner({
    db,
    activityRead: outsideRead,
    claudeJobs: async (id, ref) => {
      // As in observeOwnRuns, a released worker with no other holder lost its jobs with its process.
      if (!claudeAdapter.hold(id).live && ownRecord(db, id)?.otherHolder === false) return false
      return (await pendingClaudeJobs(ref)).length > 0
    },
    runs: { startRun: (p, m, o) => supervisor.startRun(p, m, o), continueRun: (r, m) => supervisor.continueRun(r, m), interrupt: (r) => supervisor.interrupt(r) },
    settings: shiftSettings,
    schedule: () => parseSchedule(getSetting(db, SCHEDULE_KEY)),
    startingChoice: (model, effort) => shiftStartingChoice({ model, effort }, shiftSettings(), () => {
      const preferred = getSetting(db, AGENT_PREFERRED_KEY)
      if (isCliProvider(preferred)) assertShiftProvider(preferred)
      return defaultAgentChoice(db, agents.current())
    }),
    changed: shiftsChanged,
    holdAwake: () => {
      const blocker = powerSaveBlocker.start('prevent-app-suspension')
      return () => powerSaveBlocker.stop(blocker)
    },
  })
  shiftRunner = shifts
  // Reconciliation is not a new turn end. Providers that can keep running after quit
  // still send us live outcomes until their adapters actually disconnect.
  const handlesTurnNotice = (run: Run) => runsSettled && !SMOKE && isOrbitDriven(run) &&
    (!quitGuard.quitting || !endingWithOrbit.includes(run.provider))
  function readCopilotUsage(nativeRef: string) {
    void watcher?.refreshCopilot(nativeRef)
  }
  // A run whose native ref arrives takes its board card (group and pin) to its new key, so the board refetches.
  // A run's Orbit-side thread lines (its notices, its speed) reload its open thread view.
  const supervisor: RunSupervisor = new RunSupervisor(
    db,
    { claude, codex, gemini, copilot, dot },
    // Every run change: the board hears it throttled; a side session wait checks its run at once, and a shift item
    // whose session now waits on Chad (or works again) moves.
    (runId, relink, change) => {
      if (relink) {
        const rows = relinkedRows(db, runId, change?.prior ?? null, dotParts.board)
        if (rows.outside.size) broadcast({ kind: 'outside', outsideIds: [...rows.outside] })
        for (const id of rows.runs) throttledSessions(id)
      } else throttledSessions(runId)
      if (change?.firstOutput && inView()) firstThreadOutput(runId, watching)
      turnWaits.changed(runId)
      shifts.sessionsChanged(runId)
    },
    // Tasks and the housekeeper's model jobs hear only of the runs whose turns Orbit analyzes (never the dot's).
    combineHooks(analyzedOnly(combineHooks(jobs, forYou)), {
      onCardMoved: () => broadcast({ kind: 'board' }),
      onTurnEnded: (run) => {
        quitGuard.turnEnded()
        usageService.turnEnded(run.provider)
        if (run.provider === 'copilot' && run.nativeRef) readCopilotUsage(run.nativeRef)
        turnWaits.turnEnded(run)
        shifts.turnEnded(run)
      },
      onThreadChanged: (run) => broadcast({ kind: 'thread', key: sessionKey({ type: 'run', id: run.id }) }),
      // A run Orbit started or resumed found its folder there; a stat can work without macOS's grant, so a guarded folder
      // not granted yet is Orbit's only once its root's check opens it.
      onFolderReached: (run) => void checkGuardedRoot(folderChecks, run.folder, homedir(), (root) => folderGrants.grant(root)),
    }, {
      onTurnEnded: (run, seq) => {
        if (run.status === 'failed' && handlesTurnNotice(run)) notifyTurnEnd(run, seq)
      },
      onTurnCompleted: (run, seq) => {
        if (run.managedResult || !handlesTurnNotice(run) || run.stopping || !run.hasOutput || !sessionDesktop || !workNoticeOn('notices.finished')) return
        housekeeperJobs.afterWaiting(run.id, seq, current => notifyTurnEnd(current, seq))
      },
    }),
    // A quit waiting for idle looks again as messages waiting behind a slash command go; what waits at a quit goes once
    // Orbit is back and detection finished, unless its provider is hidden or missing by then. Runs get the session tools
    // while their socket listens.
    // Each run gets Chrome by its provider's setting (Settings > Providers) when Chrome is installed.
    {
      onManagedTurn: (agentId, runId, turn) => {
        try {
          managed.runs.turnSettled(agentId, runId, turn)
        } catch (error) {
          console.warn('[orbit] could not update the managed session card', error)
        }
        afterCommit(db, () => {
          settledAgents.add(agentId)
          throttledSessions(runId)
        })
      },
      onHeartbeat: (id) => {
        includeHeartbeat(id)
        // A heartbeat may be the only activity for minutes. Keep local readers current
        // even when no other change flushes the renderer's silent ids.
        const event = { kind: 'sessions' as const, runIds: [id] }
        board.changed(event)
        cardEvents.changed(event)
        menuBar?.changed(event)
      },
      onDeliveryIdle: runId => wakeFollowUps(db, [runId]),
      heldChanged: (runId) => {
        wakeFollowUps(db, [runId])
        quitGuard.turnEnded()
        turnWaits.changed(runId)
      },
      providerShown: providerShown(db, agents),
      providersKnown,
      sessionTools: () => tools.listening,
      exposedTools: () => tools.exposed(),
      routerAvailable,
      chrome: (provider) => (isChromeProvider(provider) ? chromeFor(getSetting(db, CHROME_KEYS[provider]), chromeInstalled()) : undefined),
    },
  )
  runSupervisor = supervisor
  // Replies sent while a session is mid-turn where it runs, sent when it may be replied to.
  const heldReplies = new HeldReplies(broadcast, { providersKnown })
  // Shell commands Chad runs from a thread view (`!cmd`): each change goes to that view as the commands themselves. A
  // change follows every command's end, so a pending quit-when-idle hears of it there.
  shellRuns = new ShellRuns((key, shells, outputOnly) => {
    broadcast({ kind: 'shells', key, shells, outputOnly })
    if (!outputOnly) quitGuard.turnEnded()
  })
  // The thread view's terminal panels. Each change goes to the views; a terminal that stops being busy may let a pending
  // quit-when-idle go ahead.
  terminals = new TerminalManager(forkTerminalHost, {
    changed: (key, list) => {
      broadcast({ kind: 'terminals', key, terminals: list })
      quitGuard.turnEnded()
    },
    data: sendTerminalData,
    // A prompt an agent's TUI took: its run counts at a quit until its record shows it.
    agentSubmit: (key) => {
      const runId = runOfTerminalKey(key)
      if (runId) supervisor.terminalSubmitted(runId)
    },
  })
  // Which Claude sessions a live CLI holds, kept in the store as it changes, and how a reply reaches a session its own
  // app or CLI holds (a Claude inbox, a Codex queue). Read only until Chad replies.
  const { liveness: live, replies, quit: quitReplies, rememberPost } = liveReplies({
    db,
    codex,
    // Orbit's own children register like any CLI; they never count as another process holding a session.
    ownPids: () => claude?.ownPids() ?? new Set<number>(),
    openExternal: (url) => shell.openExternal(url),
    broadcast,
    onChange: (refs) => {
      // Losing the observed process can end a wait without another write to its record.
      const runs = rowData.send(refs.map(nativeRef => ({ provider: 'claude', nativeRef })))
      for (const id of runs) {
        turnWaits.changed(id)
        shifts.workerRecordsChanged(id)
      }
      void heldReplies.sendDue()
    },
    // A Claude rename queued while no process held the session goes out to the holder the read found (renamePush,
    // made below, before anything reads the registry); the first read reports every session already running, so one
    // queued before a restart goes out then.
    onStarted: (started) => void renamePush.drain(started),
  })
  liveness = live
  closeReplies = quitReplies
  // A Claude session's TUI opens in Orbit's terminal only when the registry, read now, shows no other process holding it.
  const liveHolder = replies.live?.holderNow
  sessionTerminals = new SessionTerminals({ db, supervisor, terminals, ...(replies.codexTerminal ? { codexTerminal: replies.codexTerminal } : {}), ...(liveHolder ? { liveHolder } : {}) })
  registerTerminalIpc(ready, sessionTerminals, terminals, () => quitGuard.quitting)
  // Session rename, Orbit to app: a rename goes to Codex over Orbit's app-server, or into the live Claude desktop
  // session's inbox as one request to call the desktop's own rename tool (its approval allowed unseen above).
  const renamePush = new RenamePush({ db, codex, liveness: live, broadcast, remember: rememberPost })
  renames = renamePush
  // Each provider's sessions started outside Orbit: listed, watched, read and opened through its source. Records are
  // read through the supervisor, bounded like a restart check. Building them starts nothing.
  const sources = [
    claudeSource({ signalsDir: claudeSignalsDir(), readHistory: (nativeRef) => supervisor.readHistory('claude', nativeRef), live: (ids) => live.refresh(ids) }),
    codexSource({
      codex,
      readHistory: (nativeRef, through) => supervisor.readHistory('codex', nativeRef, undefined, through),
      readLatestTurn: (nativeRef, turnId, signal) => readHistoryCapped({
        connected: () => codexAdapter.connected(),
        readHistory: (ref, stop) => codexAdapter.readLatestTurn(ref, turnId, stop),
      }, nativeRef, signal),
    }),
    copilotSource({ get home() { return copilotAdapter.profile }, readHistory: (nativeRef, through) => supervisor.readHistory('copilot', nativeRef, undefined, through) }),
    geminiSource({ readHistory: (nativeRef) => supervisor.readHistory('gemini', nativeRef) }),
    dotSource({ dataRoot: orbitHome(), readHistory: (nativeRef) => supervisor.readHistory('dot', nativeRef) }),
  ]
  // The Agents tab's standing agents, each read only from its own store, and Codex Cloud from its last fetch, kept in the
  // hub, which tells the windows only when a source's read changed. Claude desktop's tasks are read again at each session
  // scan's end, from the Claude app state that scan read (onScanned), and the routines sessions saw when a scan found
  // new ones (onRoutinesChange); the Codex app's automations when its database is written, watched here, and at each
  // scan's end too (invalidateAfterScan), for a database the watch could not see.
  let claudeAppState: Map<string, AppState> | null = null
  // The Codex binary Orbit uses (the ChatGPT app's), for the fetches that run it; null when it is not installed.
  const codexBinary = async (): Promise<string | null> => {
    const bin = codexBinPath()
    return isExecutable(bin) ? bin : null
  }
  const desktopRows = () => ({
    approvalFor: (provider: Provider, ref: string) => approvals?.forSession(provider, ref)[0], dot: dotParts.board(), dotTaskIds: dotParts.taskIds(),
  })
  const board = boardProjection(db, desktopRows)
  // Only an approved project view needs full card details (including folders, costs and tickets).
  // Read them lazily and patch just the rows named by each change, across all plugin views.
  const pluginRows = pluginCardRows((only, ids) => boardRows(db, sources, {
    ...desktopRows(), only, runIds: only === 'runs' ? ids : undefined, outsideIds: only === 'outside' ? ids : undefined,
  }))
  const cardEvents = pluginCardEvents(pluginRows.changed)
  const resolveClaude = () => installedClaudeBin(claudeChildEnv())
  invalidateSurfaceData = registerPluginSurfaces(plugins, (session) => !!(session.type === 'run' ? getRun(db, session.id) : getExternalSession(db, session.id)),
    { db, rows: pluginRows.read, changedRows: pluginRows.patch, onChange: cardEvents.subscribe, binary: codexBinary,
      claude: claudeConnector(resolveClaude, waitForView),
      viewClaude: visible => claudeConnector(visible(resolveClaude), waitForView) })
  // The dot's service: refreshed at the start (below), on its setting and on Check again; it broadcasts its status.
  // Its updates watch the board's rows and hear every broadcast change; its Agents entry is read again
  // when its run or its state changes.
  const dotParts = wireDot({
    db,
    adapter: dot,
    codex: codexAdapter,
    codexBinary,
    version: app.getVersion(),
    dataRoot: orbitHome(),
    broadcast,
    allowed: looksForDot(process.env),
    rows: board.read,
    standingChanged: () => void standing?.invalidate('dot'),
  })
  dotWiring = dotParts
  // A Codex sign-in change (signed in, out, or as someone else) decides the dot again: the account may have its own dot.
  const stopBroadcasts = onBroadcast((e) => {
    if (!directBoardChanges.has(e)) board.changed(e)
    if (e.kind === 'sessions') wakeFollowUps(db, e.runIds)
    if (e.kind === 'thread' && e.key.startsWith('run:')) wakeFollowUps(db, [e.key.slice(4)])
    if (e.kind === 'settings') wakeFollowUps(db)
    cardEvents.changed(e)
    dotParts.onChange(e)
  })
  const stopAccountChanges = codexAdapter.onAccountChange(() => {
    sites?.codexAccountChanged?.()
    dotParts.accountChanged()
  })
  stopDotListening = () => {
    stopBroadcasts()
    stopAccountChanges()
  }
  const hub = standingHub(
    [
      claudeDesktopStanding({ appState: () => claudeAppState }),
      claudeCloudStanding(db),
      codexAppStanding(),
      codexCloudStanding({ codexBinary }),
      dotParts.standing,
    ],
    { onChange: () => broadcast({ kind: 'standing' }) },
  )
  standing = hub
  // The Sites tab's sites: Claude artifacts from what the session scan stored (told when a scan found new ones,
  // onArtifactsChange), and ChatGPT Sites from the last fetch through Codex's Sites connector, made when the tab asks.
  // Site collections (site MCPs) are read the same way, through the CLI that has each server, on that CLI's sign-in.
  // Both keep their last fetch in the data root, so a launch lists it at once and fetches only when it is stale.
  const sessionOf = sessionOfIn(db)
  const siteHub = sitesHub(
    [
      claudeArtifactsReader(db, sessionOf),
      chatgptSitesReader({ codexBinary, sessionOf, store: siteStore(join(orbitHome(), 'sites', 'chatgpt.json'), parseSavedChatgptSites) }),
    ],
    {
      onChange: accountChanged => broadcast(accountChanged ? { kind: 'sites', accountChanged } : { kind: 'sites' }),
      collections: siteCollectionsReader({
        open: async (cli, signal) => {
          if (cli === 'codex') {
            const bin = await codexBinary()
            return bin ? codexSession(bin, signal) : null
          }
          const bin = await installedClaudeBin(claudeChildEnv())
          return bin ? claudeSession(bin, signal) : null
        },
        onChange: () => broadcast({ kind: 'sites' }),
        store: siteStore(join(orbitHome(), 'sites', 'collections.json'), parseSavedCollections),
      }),
    },
  )
  sites = siteHub
  stopStandingWatch = watchFiles(codexAppDbFiles(), throttle(() => void hub.invalidate('codex-app'), STANDING_WATCH_MS))
  // The thread view's live updates: one read-only file watch per session it shows, on that session's record.
  watches = new SessionWatches({
    resolve: (ref) => recordPathOf({ db, sources }, ref, readCopilotUsage),
    inView,
    watchFile: (path, onChange, onGone) => {
      const w = watchFs(path, { persistent: false }, (event) => (event === 'rename' ? onGone() : onChange()))
      w.on('error', onGone)
      return w
    },
    broadcast,
  })
  // The watcher starts in the start; a scan asked for before then waits for it like every other call.
  // Closing a thread view lets go of a Codex request held only because it was open there.
  const threadWatches = {
    watch: (ref: Parameters<SessionWatches['watch']>[0]) => watches!.watch(ref),
    unwatch: (ref: Parameters<SessionWatches['unwatch']>[0]) => {
      watches?.unwatch(ref)
      approvals?.recheckHolds()
    },
  }
  const visibilitySetting = visibilityOnSetting(usageService, modelService)
  // The bell's notifications: what each release since this Mac's first brought, from the release history the packaged
  // app carries (a dev build carries none; read once, when first asked for, and one that is there but does not read is
  // logged and said in Settings), and the notifications sessions send.
  const releaseNotes = releaseNotesLoader(releaseNotesFile(__dirname))
  const notifications = new Notifications(db, app.getVersion(), releaseNotes, {
    onChange: () => broadcast({ kind: 'notifications' }),
  })
  // macOS notifications: a session's click opens that session; an update's brings Orbit forward, where it waits.
  const desktop = (open: (link: string) => void) =>
    Notification.isSupported() ? nativeNotices({ create: (options) => new Notification(options), open }) : undefined
  const sessionDesktop = desktop((link) => {
    if (link.startsWith('run:')) deepLinks.showPlace(link)
    else deepLinks.open(link)
  })
  // A setting that started sending session content to a company (store/settings.ts keeps its notice in the bell as it
  // moves there, by any path, reading housekeeping's and Tasks' agent from the detection as found): shown once on the
  // desktop, at the change or, for one kept before this listener (a write at startup, or one the last run quit before
  // showing), here at launch. A click opens the Settings page that turns it off.
  const sendingDesktop = desktop((place) => deepLinks.showPlace(place))
  pluginUpdates = new PluginUpdates(db, github, {
    ready: () => plugins.ready(),
    installed: () => pluginStore.list().map(row => row.active),
    current: key => pluginStore.get(key)?.active,
    visible: inView,
    changed: () => broadcast({ kind: 'pluginCatalog' }),
    notice: (key, name, version) => {
      if (!notifications.pluginUpdate(key, name, version) || !version || pluginAcceptance || SMOKE) return
      sendingDesktop?.({ title: pluginUpdateTitle(name, version), body: 'Review the update in Plugins.',
        session: '', link: settingsPlace('plugins') }).catch((error: unknown) =>
        console.warn(`[orbit] Plugin notification failed: ${errorMessage(error)}`))
    },
  })
  registerPluginIpc(plugins, pluginUpdates)
  const showSending = () => {
    for (const n of notifications.takeUnshownSending()) {
      sendingDesktop?.({ title: n.title, body: n.body, session: '', link: settingsPlace(n.section) }).catch((err: unknown) =>
        console.warn(`[orbit] a sending notice was not shown on the desktop (it is in the bell): ${errorMessage(err)}`))
    }
  }
  onSendingNotice(db, showSending, agents.found)
  showSending()
  const attention = { focused: () => BrowserWindow.getFocusedWindow() !== null, log: (message: string) => console.warn(message) }
  const workNoticeOn = (key: WorkNoticeKey) => workNoticeEnabled(key, getSetting(db, key))
  const notifyTurnEnd = turnNotices({
    ...attention,
    enabled: workNoticeOn,
    show: sessionDesktop,
    endEvent: (run, seq) => listEventsForRun(db, run.id, { afterSeq: seq - 1, uptoSeq: seq })[0],
    busy: (run) => reportsToAgent(db, run.id) || (run.status === 'idle' &&
      (supervisor.heldFor(run.id).length > 0 || listOpenPendingForRun(db, run.id).length > 0)),
    viewing: (run) => watching(sessionKey({ type: 'run', id: run.id })) ||
      (run.nativeRef !== null && shownInThread(db, watching, run.provider, run.nativeRef)),
  })
  const needsYouNotices = new NeedsYouNotices({
    ...attention,
    enabled: workNoticeOn,
    show: sessionDesktop,
    keep: (notice) => notifications.addSessionNotice(notice),
    startedAt: Date.now() - process.uptime() * 1000,
    viewing: (item) => {
      const session = item.link ? parseOrbitUrl(item.link) : null
      return watching(item.opens) || (session !== null && shownInThread(db, watching, session.provider, session.ref))
    },
    bounce: () => void app.dock?.bounce('informational'),
  })
  const updateNotice = updateNotices({
    ...attention,
    show: desktop(() => void deepLinks.show()),
    shown: () => getSetting(db, UPDATE_SHOWN_KEY),
    markShown: (version) => setSetting(db, UPDATE_SHOWN_KEY, version),
  })
  const reminders = new Reminders(db, () => broadcast({ kind: 'notifications' }), sessionDesktop,
    ids => broadcast({ kind: 'reminders', ids }))
  stopReminders = () => {
    powerMonitor.off('resume', reminders.wake)
    reminders.stop()
  }
  const isProviderShown = providerShown(db, agents)
  const dotStatus = {
    status: () => dotParts.service.status(), refresh: () => dotParts.service.refresh(),
    board: dotParts.board, taskIds: dotParts.taskIds,
  }
  const sessions = createSessionDeps(db, supervisor, {
    ready, broadcast, sources, folderChecks, dot: dotStatus, routerAvailable,
    contextualReplies: jobs.replies, held: heldReplies, providerShown: isProviderShown,
    approvals, shells: shellRuns, grantFolder: (root) => folderGrants.grant(root), ...replies,
  })
  const completion = sessionCompletion(db, broadcast, terminals)
  const managed = createManagedRuntime(sessions, {
    orbitHome, jobs, providersDetected: () => !!agents.current(), quitting: () => quitGuard.quitting,
    broadcast, requestsChanged: (runId) => turnWaits.changed(runId),
    onResume: (wake) => {
      powerMonitor.on('resume', wake)
      return () => { powerMonitor.off('resume', wake) }
    },
  })
  stopManagedRuns = managed.dispose
  if (!SMOKE) void Promise.all([ready, providersKnown]).then(() => managed.start(), () => {})

  const runningVersion = app.getVersion()
  // The updater loads after launch has adopted the environment (including proxies). Its promise exists
  // before tools or IPC can ask for it, and updates do not delay launch.
  const updatesEnabled = process.platform === 'darwin' && app.isPackaged && !SMOKE && !pluginAcceptance
  const updates = createUpdateAccess(ready, updatesEnabled ? async () => {
    if (quitGuard.quitting) return undefined
    const { default: { autoUpdater } } = await import('electron-updater')
    if (quitGuard.quitting) return undefined
    // Squirrel.Mac (Electron's own autoUpdater) says when each download is staged, so a restart installs it.
    const loaded = new Updater(autoUpdater, nativeUpdater, {
      // The bell lists a downloaded update (told as a notifications change when it changes), and the desktop tells it once.
      onChange: (state) => {
        broadcast({ kind: 'update', ...state })
        notifications.setReady(state.ready)
        updateNotice(state)
      },
      // Restart to update quits as Cmd+Q does: through the quit guard, whose preparation lets Claude and Codex
      // runs go before the install (installOnQuit, in before-quit) restarts Orbit.
      quit: () => app.quit(),
      confirmRestart: async (version, signal) => {
        if (quitGuard.quitting) throw new Error('Orbit is quitting')
        const win = BrowserWindow.getFocusedWindow()
        if (!win || !app.isActive()) throw new Error('Bring the Orbit window to the front to confirm a restart')
        const { response } = await dialog.showMessageBox(win, { ...restartDialog(version), signal })
        return response === 1
      },
      restartWhenIdle: (cancel) => quitGuard.restartWhenIdle(() => managed.runs.busy || restartBusy(), cancel),
      // The install starts only once its quit was prepared: the runs are let go and new starts refused, so Orbit
      // cannot carry on. After saying why, the quit goes through as a plain quit, and the next launch takes the
      // runs back.
      onInstallFailed: (message) =>
        void dialog
          .showMessageBox({ type: 'error', message: 'Orbit could not restart into the update', detail: message })
          .then(() => app.quit()),
      onRestartAbandoned: () => quitGuard.standDown(),
      log: (message) => console.error(message),
    })
    loaded.start()
    // Orbit's window coming to the front looks again, at most every ten minutes (Updater.checkIfStale).
    app.on('browser-window-focus', () => !quitGuard.quitting && loaded.checkIfStale())
    return loaded
  } : undefined, (err) => console.error(`[orbit] updates are off: ${errorMessage(err)}`))
  updateAccess = updates

  // Showing a provider again reads its usage and models now; hiding one drops its usage at once. A Phone setting
  // reaches its provider's sessions at once: off disconnects running ones.
  const onSetting = (key: string) => {
    visibilitySetting(key)
    dotParts.onSettingChanged(key)
    // Settings > Shifts (Night shift's time and days, keeping the Mac awake) or the schedule whose timezone places Night
    // shift and whose workday start is its cutoff: the next start is armed again (from now, when Night shift moved),
    // and the wake held or let go.
    if (key === SHIFT_SETTINGS_KEY || key === SCHEDULE_KEY) {
      // The runner signals any changed shift items itself. A settings edit alone leaves board rows alone.
      void shifts.settingsChanged()
    }
    for (const provider of REMOTE_CONTROL_PROVIDERS) if (key === REMOTE_CONTROL_KEYS[provider]) applyRemote(provider)
  }

  const reviewSettings = async (message: string, action: string, detail: string, signal?: AbortSignal) => {
    const win = BrowserWindow.getAllWindows().find(w => w.isVisible() && !w.isMinimized() && isOrbitPage(w.webContents.getURL()))
    if (!win) throw new Error('Open Orbit to review these settings.')
    // macOS needs a parent for AbortSignal to dismiss the sheet.
    const { response } = await dialog.showMessageBox(win, {
      type: 'question', message, detail, buttons: [action, 'Cancel'], defaultId: 1, cancelId: 1, signal,
    })
    return response === 0
  }

  bindSessionTools(sessions, {
    ready, reminders, server: tools, waits: turnWaits, supervisor, commands, sites: () => siteHub,
    saveAgent: managed.saveAgent, conversation: managed.conversation,
    linear: () => officialPluginState(pluginStore, linearPlugin.source),
    updates: { runningVersion, load: () => updates.ready },
    updater: () => {
      const current = updates.current()
      return current && { staged: !!current.stagedVersion }
    },
    // Every notify is listed in the bell; where this Mac shows no notifications from Orbit, it says Orbit cannot show them.
    showNotice: listedNotices((notice) => notifications.addSessionNotice(notice), sessionDesktop),
    projectApproved: (folder) => broadcast({ kind: 'trackerPermissions', folder }),
    confirmProjectApproval: (detail, signal) =>
      reviewSettings('Remember these tracker permissions for this project?', 'Allow for Project', detail, signal),
    preferences: {
      confirm: (detail, signal) => reviewSettings('Change how Orbit works on this Mac?', 'Save preferences', detail, signal),
      async outsideApprovals(provider, enabled) {
        if (!hookPaths) throw new Error('Provider hooks are unavailable in this copy of Orbit.')
        const info = await setApprovalHook(db, provider, enabled, hookPaths)
        broadcast({ kind: 'settings', key: APPROVAL_HOOK_KEYS[provider], reviewed: true })
        if (info?.state === 'needs_trust') return 'Installed. Approve the hook in Codex Settings → Hooks.'
        if (info?.state === 'unreadable') return 'The provider file was unreadable. Check Settings → Approvals.'
        return 'Saved on this Mac.'
      },
      changed(keys) {
        housekeeperJobs.replies.settingsChanged(keys)
        for (const key of keys) {
          broadcast({ kind: 'settings', key, reviewed: true })
          if (key !== SHIFT_SETTINGS_KEY || !keys.includes(SCHEDULE_KEY)) onSetting(key)
        }
      },
    },
    // The watcher is up once launch is ready. With it off, session_cost reports the last figure read.
    readUsage: async (sessions) => {
      if (!watcher) throw new Error('Orbit is not reading session records in this launch')
      return watcher.readUsage(sessions)
    },
  })

  registerIpc(db, supervisor, jobs, {
    briefingRows: board.read,
    mcpProgress,
    agents, agentRuns, env: envAdopted, ready, sessions, managed, completion,
    quitting: () => quitGuard.quitting,
    scanOutside: async () => {
      if (!watcher) return
      // The full pass includes Claude desktop metadata. Wait for its scheduled rows too, without
      // walking the session directory a second time on the same click.
      await watcher.refreshAll()
      await hub.invalidate('claude-desktop')
    },
    forYou: () => forYouRunner,
    standing: () => hub,
    sites: () => siteHub,
    watches: threadWatches,
    hookPaths: () => hookPaths,
    approvals: approvals ?? null,
    pushRename: (provider, ref) => renamePush.push(provider, ref),
    shells: shellRuns,
    terminals,
    commands,
    openSession: (url) => deepLinks.follow(url),
    onSetting,
    mobile: () => mobile,
    remoteControl: {
      status: (provider) => remotes[provider].status(),
      devices: () => codexRemoteControl.devices(),
      pair: () => codexRemoteControl.pair(),
    },
    // Check again reads usage and models again too, for the providers it found (the renderer hears usage and models
    // changes), and looks for the dot again (Codex may have been signed in meanwhile).
    onAgentsChecked: () => {
      void usageService.refresh()
      void modelService.refresh()
      void dotParts.service.refresh()
    },
    // An updated CLI may list new models: its list is read again, Claude's under its new version (claudeVersionSeen
    // reads once per version), so the next model menu does not read it a second time.
    onAgentUpdated: (provider) =>
      void (provider === 'claude' ? supervisor.cliVersion('claude').then((v) => modelService.claudeVersionSeen(v)) : modelService.refresh([provider])).catch(
        (err: unknown) => console.error(`[orbit] reading ${provider}'s models after its update failed: ${errorMessage(err)}`),
      ),
    // The model menu asks for the version each time it opens: an upgrade since Claude's list was read reads it again.
    onClaudeVersion: (version) => void modelService.claudeVersionSeen(version),
    dot: dotStatus,
    openrouter: openRouter,
    shifts: { runner: shifts, changed: shiftsChanged },
  })
  registerUsageIpc(usageService, hours, ready)
  registerModelsIpc(modelService)
  // Voice: live on Codex runs through Orbit's own app-server, on-device transcription for every other session.
  liveVoice = new CodexLiveVoice({ db, codex, runs: supervisor, send: sendVoice })
  speech = new DeviceSpeech({ binary: appSpeechBinary(app, process.resourcesPath), send: sendVoice })
  registerVoiceIpc(liveVoice, speech, ready, () => quitGuard.quitting)
  registerUpdateIpc(runningVersion, updates)
  registerNotificationsIpc(notifications, releaseNotes)
  // A Codex request is held only while Chad can see it in Orbit: leaving the window lets go of the rest.
  app.on('browser-window-blur', () => setImmediate(() => approvals?.recheckHolds()))
  // Usage and model reads skipped while Orbit was out of view are caught up when Chad comes back to it.
  app.on('browser-window-focus', () => {
    resumeReads()
    watches?.resume()
    models?.resume()
  })
  createWindow()
  // After the window is on its way, so reading the history never holds it up.
  const release = notifications.noteLaunch()
  if (!SMOKE) {
    powerMonitor.on('resume', reminders.wake)
    reminders.wake()
  }
  if (release && process.platform === 'darwin' && app.isPackaged && !SMOKE) void refreshVortexIcon(db, release)
  // The menu bar icon: what waits on Chad, reachable without the window. Not in smoke, which checks a headless launch.
  // It reads the board once the launch is ready, after the window's first reads.
  if (!SMOKE) {
    const bar = openMenuBar({
      state: menuState(board, () => notifications.list()),
      // Each read of the Needs you column tells the cards that entered it since the last.
      onRead: (state) => needsYouNotices.seen(state.needsYou),
      markRead: (shown) => notifications.markAllRead(shown),
    })
    menuBar = bar
    onBroadcast((event) => bar.changed(event))
    // A launch that fails is reported by its own handler; the icon then never reads.
    ready.then(
      () => {
        if (!quitGuard.quitting) {
          mobile = mobileMenu({ db, displayBoard: board, supervisor, startingChoice: () => defaultAgentChoice(db, agents.current()), claude: claudeAdapter, home: homedir(), sources, folderChecks,
            held: heldReplies, providerShown: isProviderShown, ...replies,
            boardChanged: () => broadcast({ kind: 'board' }),
            saveSessionDone: completion.save,
            work: { managed: managed.runs, todosChanged: notifyTodos },
            codex: codexAdapter, gemini: geminiAdapter,
            steer: {
              current: (runId, threadId, turnId) => codexAdapter.canSteer(runId, threadId, turnId),
              send: async (runId, params, current) => {
                const ack = await codexAdapter.steerCurrentTurn(runId, params, current)
                // The mobile handler commits the message and its receipt after send returns.
                if (ack) setImmediate(() => throttledSessions(runId))
                return ack
              },
            },
          }, () => broadcast({ kind: 'mobile' }))
          broadcast({ kind: 'mobile' })
        }
        bar.start()
      },
      () => {},
    )
  }
  app.on('activate', () => {
    // Not during a quit's teardown, which has closed the windows for good.
    if (!quitGuard.quitting && BrowserWindow.getAllWindows().length === 0) createWindow()
  })
  // Coming back to Orbit drops a pending quit-when-idle and the restart into an update it was holding, unless the quit
  // dialog is what Chad came back to (QuitGuard.activated); a system shutdown is never held.
  app.on('did-become-active', () => quitGuard.activated())
  powerMonitor.on('shutdown', () => {
    quitGuard.allow()
    teardown.release()
  })
  // The Codex watcher a quit left is stopped while the terminal's environment is read (it needs none of it): one client
  // at a time takes its threads' requests, so the start waits for it before taking any run back. Stopping it after the
  // read instead would add the stop (165 ms measured, Electron keeper mode) to each launch that takes Codex turns back.
  const stopped = stopCodexWatcher().catch((err: unknown) => console.warn(`[orbit] could not stop the codex watcher: ${errorMessage(err)}`))
  watcherStopped = stopped
  // The start, once the terminal's environment is in. A quit already under way starts none of it.
  return async (): Promise<void> => {
    if (quitGuard.quitting) return
    // Agent detection reads the PATH just adopted; it runs alongside the check of last time's runs.
    // Usage and model reads start once it has answered, so they ask only installed providers.
    void agents
      .detect()
      .catch((err: unknown) => console.warn(`[orbit] agent detection failed: ${errorMessage(err)}`))
      .finally(() => {
        providersDetected()
        if (quitGuard.quitting || !readsUsage(process.env, SMOKE)) return
        usage?.start()
        models?.start()
      })
    // The ChatGPT dot is looked for now, with the terminal's PATH in (it reads the sign-in through Codex). Only a launch
    // on the real data root, or one that asks (ORBIT_DOT=1), reaches chatgpt.com: in tests, smoke and checks it reads off.
    void dotWiring?.service.refresh()
    // Orbit's approval hooks (Chad's call: on by default, each off in Settings): each provider's entries, which carry
    // the forwarder in their command, are installed in or removed from its user settings (Claude's settings.json,
    // Codex's hooks.json, which Chad trusts once in Codex), where the environment puts them.
    if (approvals) {
      const paths = approvalHookPaths()
      hookPaths = paths
      const applied = HOOK_PROVIDERS.map((provider) =>
        applyApprovalHook(provider, approvalHookOn(getSetting(db, APPROVAL_HOOK_KEYS[provider])), paths).catch((err: unknown) =>
          console.error(`[orbit] could not set up the ${provider} approval hook: ${errorMessage(err)}`),
        ),
      )
      // Then the scripts older builds wrote for those hooks and for runs' session tools go, once nothing can run them
      // (leftoverScripts.ts): a launch with none left only looks for them.
      void Promise.all(applied)
        .then(() => removeLeftoverScripts(paths.hooksDir, everyHooksFile(paths), userProcesses))
        .catch((err: unknown) => console.warn(`[orbit] could not remove the scripts older builds left: ${errorMessage(err)}`))
    }
    // A quit lets turns still running go on (Claude's under their keepers, Codex's in Orbit's app-server), so each run
    // active at the quit is first taken back by its adapter, and only one that cannot be is settled from its provider's
    // record, all before any IPC call can act on it, and after the Codex watcher a quit left has stopped (above). Each
    // attempt and read waits up to 10 s, all in parallel. The window is open meanwhile, its board showing the runs as
    // the quit left them (registerIpc's early channels); every other IPC call waits for the start. The session tools'
    // socket is open by then, so a run taken back gets them.
    await Promise.all([stopped, toolsOpen])
    await supervisor.reconcileAfterRestart()
    runsSettled = true
    // Shifts catch up with what happened while Orbit was closed (a check cut off runs again, a turn that ended is
    // checked, a Night shift missed while closed starts once if its cutoff has not passed), then start what is due;
    // again on each wake and unlock. A check can take minutes, so nothing waits on it.
    const shiftsCatchUp = (): void => void shiftRunner?.reconcile().catch((err: unknown) => console.error(`[orbit] shifts could not catch up: ${errorMessage(err)}`))
    if (!quitGuard.quitting) {
      shiftsCatchUp()
      powerMonitor.on('resume', shiftsCatchUp)
      powerMonitor.on('unlock-screen', shiftsCatchUp)
    }
    // Open tasks that never had a kind (made before task kinds existed) are labeled, at each launch while any is left
    // (Tasks keeps them yours until then); fire and forget, and what a pass leaves is asked about at the next launch.
    if (!quitGuard.quitting) {
      void relabelKinds({
        db,
        housekeeper: () => housekeeperJobs.housekeeper(),
        limit: (fn) => housekeeperJobs.limited(fn),
        notify: notifyTodos,
        log: (m) => console.error(m),
      })
        .then((outcome) => console.error(`[orbit] relabel of open tasks: ${outcome}`))
        .catch((err: unknown) => console.error(`[orbit] relabel of open tasks crashed: ${errorMessage(err)}`))
    }
    // The approval hook's markers land here; created now, whatever the setting, so the folder watch can start on it.
    await mkdir(claudeSignalsDir(), { recursive: true }).catch((err: unknown) => console.warn(`[orbit] could not create the approval signals folder: ${errorMessage(err)}`))
    // Sessions started outside Orbit: scanned now, every minute while a window is open, and whenever one gains focus.
    // Nothing is filed without Chad's click. A quit already under way starts none of it. Test only:
    // ORBIT_OUTSIDE_WATCH=0 leaves the watcher off, so a launch that is not about outside sessions never lists the
    // machine's real ones.
    if (!quitGuard.quitting && process.env['ORBIT_OUTSIDE_WATCH'] !== '0') {
      // Where each recent session folder's code stands in git, read after a scan pass off the scan's path, each folder
      // only once it is due (local git only: never a fetch, never a ref written).
      const moved = new Set<string>()
      const workFolders = new WorkFolderFollower({
        sessions: (since) => followedSessions(db, since),
        set: (s, folder) => {
          const changed = setWorkFolder(db, s.nativeRef, s.folder, folder)
          if (changed) moved.add(s.nativeRef)
          return changed
        },
        prune: (listed) => pruneWorkFolders(db, listed, moved),
      })
      gitProgress = new GitProgressPoller((folders) => {
        rowData.send([...moved].map(nativeRef => ({ provider: 'claude', nativeRef })), folders)
        moved.clear()
      }, {
        follow: (since, stopped) => workFolders.follow(since, stopped),
        folders: (since) => gitProbeFolders(db, since),
        stored: (folder) => storedGit(db, folder),
        write: (folder, reading) => writeGitProgress(db, folder, reading),
        markGone: (folder, merged) => markGitGone(db, folder, merged),
        forget: (folder) => forgetGitProgress(db, folder),
        prune: (listed, removed) => pruneGitProgress(db, listed, removed),
      })
      watcher = new SessionWatcher(db, {
        usageVisible: inView,
        // Filed sessions Orbit only observes are refreshed from their records through these (read only).
        sources,
        housekeeper,
        replies: housekeeperJobs.replies,
        // Waiting checks share after-turn housekeeping's model-call slots.
        limit: (fn) => housekeeperJobs.limited(fn),
        onChange: (outsideIds, sourcesChanged) => {
          broadcast({ kind: 'outside', outsideIds, sourcesChanged })
          void heldReplies.sendDue()
        },
        // A turn in a terminal's TUI ending (its run's status, read from the record) may let a pending quit-when-idle go,
        // and end a side session wait.
        onRunChange: (ids) => {
          quitGuard.turnEnded()
          for (const id of ids) {
            throttledSessions(id)
            turnWaits.changed(id)
            shifts.workerRecordsChanged(id)
          }
        },
        // Both lists carry tickets and cost; 'sessions' also reloads a run's open thread view. A ticket shows at once;
        // a pass that changed only costs waits out the cost window, folded with the passes after it.
        onRowDataChange: rowData.scanned,
        // Routines show at once, as tickets do.
        onRoutinesChange: () => void hub.invalidate('claude-cloud'),
        // Artifacts too.
        onArtifactsChange: () => siteHub.changed(),
        // Fire and forget: the scan never waits on git or the Agents tab. Claude desktop's scheduled tasks and runs may
        // have moved: read again from this scan's Claude app state, so a run waits on Chad there as on the Board; and
        // the Codex app's automations, which its watch may have missed.
        onScanned: (appStates, readAll) => {
          if (readAll) outsideScanned()
          const claude = appStates.get('claude')
          if (claude) claudeAppState = claude
          invalidateAfterScan(hub, claude !== undefined)
          // Git progress shows only in a window on screen: with just the menu bar, or Orbit hidden, none is read (a window's
          // focus scan catches up).
          if (inView()) {
            gitProgress?.refreshNow().catch((err: unknown) => console.warn(`[orbit] git progress pass failed: ${errorMessage(err)}`))
          }
        },
        // Session rename, app to Orbit: the sessions a scan found named by their app (or whose Orbit rename landed there)
        // re-read in every view that shows them, each view told once per scan; onChange, called after, already covers
        // the outside list and its threads. A landed rename stops waiting for its confirmation.
        onTitleChange: (changes, rows) => {
          for (const c of changes) if (c.result === 'landed') renamePush.landed(c.provider, c.nativeRef)
          tellTitleChanges(db, changes, broadcast, { runs: rows.runs, outside: new Set() })
        },
        // A session Orbit drives is read for what happens there only while no process of Orbit's holds it.
        orbitHold: (runId) => supervisor.orbitHold(runId),
        releaseWhenIdle: (runId) => supervisor.releaseWhenIdle(runId),
        continuedElsewhere: (runId) => supervisor.continuedElsewhere(runId),
        // Sessions are read while anything shows them: a window, or the menu bar, which shows Needs you with none open.
        shown: () => menuBar !== undefined || BrowserWindow.getAllWindows().length > 0,
      })
      watcher.start()
      // Open Linear tickets' states, re-read every ten minutes through the housekeeping lookup (read only, Claude's own
      // Linear connector); nothing runs while housekeeping is off.
      const owners: SessionRef[] = []
      ticketRefresher = new TicketRefresher(housekeeper, () => rowData.send(owners.splice(0)), {
        active: inView,
        openTickets: (limit) => openTickets(db, limit),
        apply: (asked, states, at) => applyTicketStates(db, asked, states, at, owners),
        limit: (fn) => housekeeperJobs.limited(fn),
      })
      ticketRefresher.start()
      live.start()
      // A session's own record changing (a reply, a turn ending, the desktop app's flags) moves its card within a
      // moment; the minute interval and focus scans stay as the backstop. Watching is read only.
      watcher.watchFolders()
      app.on('browser-window-focus', () => void watcher?.scan())
      // The Tasks session reads the turn endings the watcher and runs queue, in batches while a window is open, and
      // edits the follow-ups. It starts no CLI until the first batch is due, and none while Tasks is off.
      forYouRunner = new ForYouRunner(db, {
        adapters: { claude: claudeAdapter, codex: codexAdapter, gemini: geminiAdapter },
        agents: agents.current,
        detected: () => agents.detect(),
        hasWindow: () => BrowserWindow.getAllWindows().length > 0,
        onChange: notifyTodos,
        onStatus: () => broadcast({ kind: 'foryou' }),
        onIdle: () => quitGuard.turnEnded(),
      })
      forYouRunner.start()
    } else {
      // No sessions run outside Orbit are read (a test launch): the sweep of old shift items waits on nothing.
      outsideScanned()
    }
    void removeStaleScratchFolders().then((n) => n > 0 && console.log(`[orbit] removed ${n} stale housekeeping folders`))
    void removeEmptyScratchProjects().then((n) => n > 0 && console.log(`[orbit] removed ${n} empty Claude project folders left by housekeeping`))
    resumeMessages = resumeMessageIndex(db, () => !quitGuard.quitting && inView())
    resumeMessages()
    // Not awaited, so `ready` never waits on the retention pass (./retention).
    void runRetention(db, { stopped: () => quitGuard.quitting })
    // Gemini housekeeping conversations an earlier Orbit's quit or crash left behind (agy is looked up only if any).
    void sweepConversations(new PendingConversations(), resolveGeminiBin).then(
      (n) => n > 0 && console.log(`[orbit] removed ${n} leftover Gemini housekeeping conversations`),
      (err: unknown) => console.warn(`[orbit] could not remove leftover Gemini housekeeping conversations: ${errorMessage(err)}`),
    )
    void userMcpAllowRules().then((rules) => {
      if (rules.length > 0) {
        console.warn(`[orbit] ${claudeSettingsPath()} permissions.allow pre-approves MCP tools (${rules.join(', ')}); connector lookups load user settings`)
      }
    })
  }
}

void app
  .whenReady()
  .then(() => launchInOrder({ lock: ownLock, open: openOrbit, linksReady, env: envAdopted }))
  .catch(async (err: unknown) => {
    // A launch that fails (the database will not open, the check of last time's runs throws) says why and quits,
    // instead of leaving a window that can never answer. A quit already under way only logs.
    console.error(`[orbit] launch failed: ${errorMessage(err)}`)
    if (quitGuard.quitting) return
    // A launch that already stopped the Codex watcher a quit left starts it again for the turns Orbit's app-server
    // still runs, best effort and bounded, so they are not left unwatched once Orbit exits.
    if (watcherStopped) await waitAtMost(watcherStopped.then(() => rewatchCodexTurns()), QUIT_LET_GO_MS)
    dialog.showErrorBox('Orbit could not start', errorMessage(err))
    app.exit(1)
  })

app.on('before-quit', (event) => {
  // The teardown below already ran: the quit waits for its cleanup (or the deadline), then goes through.
  if (teardown.intercept(event)) return
  // Held while background tasks that end with Orbit run (Chad chooses first) and while the quit is prepared (the runs
  // let go); nothing below runs until the quit really goes ahead, once.
  if (quitGuard.holds()) {
    event.preventDefault()
    return
  }
  // A quit Chad asked for as "Restart to update", prepared like any other, becomes the update's install, which closes
  // the windows and quits again itself (that quit goes ahead here). A launch without updates (dev, smoke) has no
  // updater and quits.
  if (updater()?.installOnQuit()) {
    event.preventDefault()
    return
  }
  speech?.cancelAll()
  copilot?.dispose()
  gemini?.dispose()
  mobile?.stop()
  menuBar?.dispose()
  // The dot's sync, its socket and any sign-in read under way stop.
  stopDotListening?.()
  stopTodoRows?.()
  stopCheckSweep?.()
  stopReminders?.()
  stopManagedRuns?.()
  dotWiring?.dispose()
  // Stops following Orbit's Codex server; the server keeps its phone connection while it runs turns past the quit.
  codexRemote?.dispose()
  // Housekeeping children and their temp folders go too; a scan still pending is redone at the next launch. The
  // housekeepers' own cleanup (Gemini's saved conversations), the usage and model reads' and the Agents tab's Codex
  // Cloud fetch's (their CLIs exited, SIGKILLed if need be, and their scratch folders gone) are waited on below, bounded.
  jobs?.dispose()
  // Each is waited on whatever the others do: a failed housekeeping cleanup never lets the quit leave a usage or model
  // CLI or a cloud fetch behind, and is still logged.
  // Every terminal is hung up (as closing a terminal window does) before its host stops. An install, a sign-in, a
  // Claude Code status read or a plugin import still running ends too: each one's process group is killed, and the
  // quit waits for what it cleans up after (an install's staging copy, its disk image's mount, its download).
  const cleanup = allCleanup([
    housekeepers?.dispose(),
    usage?.stop(),
    models?.stop(),
    standing?.dispose(),
    sites?.dispose(),
    terminals?.dispose(),
    agentRuns.stopAll(),
  ])
  watcher?.dispose()
  ticketRefresher?.dispose()
  stopStandingWatch?.()
  gitProgress?.dispose()
  stopCodexLimits?.()
  liveness?.stop()
  closeReplies?.()
  watches?.closeAll()
  // A shell command still running from a thread view ends with Orbit.
  shellRuns?.dispose()
  // Open approvals go back to their apps' own prompts.
  for (const { provider, sessionId } of approvals?.list() ?? []) recordWait(db, sessionRefKey(provider, sessionId), 'approval', false)
  void approvals?.close()
  // A session blocked waiting on a side session hears Orbit is quitting, before the socket its answer goes out on closes.
  sideSessionWaits?.close()
  sessionTools?.close()
  renames?.dispose()
  teardown.start(event, cleanup)
})

/**
 * The first step of a quit going ahead (QuitGuard.prepare), before teardown: the quit time recorded, Tasks' runs
 * stopped, then each adapter's runs let go, bounded. A system shutdown does not wait for the letting go.
 */
async function prepareQuit(): Promise<void> {
  pluginUpdates?.dispose()
  updater()?.dispose()
  // The next launch reads a session written after now, with no keeper to account for it, as written elsewhere.
  if (db) {
    try {
      markQuit(db)
    } catch (err) {
      console.error(`[orbit] recording the quit time failed: ${errorMessage(err)}`)
    }
  }
  // No link, second launch or Dock click opens a window in a process quitting.
  deepLinks.close()
  // Nothing new starts while the runs are let go: a start, send or continue now says Orbit is quitting. No shift item
  // starts either, and its checks end; an item's turn goes on as any session's does, and the next launch checks it
  // (reconcile).
  runSupervisor?.closeForQuit()
  shiftRunner?.close()
  // Tasks stops its own runs (bounded) before the adapters let go of theirs: its batches end with Orbit.
  await forYouRunner?.dispose()
  // Live voice does not outlive Orbit: codex.dispose sends its stop to the app-server, which may run on, before closing
  // the connection, and the renderer's peer connection closes with the window.
  void liveVoice?.dispose()
  // Claude and Codex turns still running go on without Orbit, each adapter deciding what of its own outlives the quit;
  // Codex once the launch's stop of the last Codex watcher settled, since its letting go may start the watcher again.
  if (claude && codex) await letRunsGo([claude, codex], QUIT_MS, watcherStopped)
}

/** The menu bar icon at both of macOS's scales, as a template image: macOS draws it in the menu bar's color. */
function menuBarImage({ x1, x2 }: MenuBarIconImages): Electron.NativeImage {
  const icon = nativeImage.createEmpty()
  icon.addRepresentation({ scaleFactor: 1, dataURL: x1 })
  icon.addRepresentation({ scaleFactor: 2, dataURL: x2 })
  icon.setTemplateImage(true)
  return icon
}

/** The menu's colored dots (DOT_COLORS), drawn at 2x so they are sharp on a Retina display and scaled down on others. */
function menuDots(): MenuDots {
  const px = DOT_POINTS * 2
  return Object.fromEntries(
    Object.entries(DOT_COLORS).map(([tone, color]) => [tone, nativeImage.createFromBitmap(dotBitmap(px, color), { width: px, height: px, scaleFactor: 2 })]),
  )
}

/** Orbit's menu bar icon, reading `state` for its dot and menu; its items open sessions and Orbit through deepLinks. */
function openMenuBar({
  state,
  onRead,
  markRead,
}: Pick<MenuBarDeps, 'state' | 'onRead'> & Pick<MenuBarActions, 'markRead'>): MenuBar {
  const plain = menuBarImage(PLAIN_ICON)
  const icons = { 'needs-you': menuBarImage(ATTENTION_ICON), news: menuBarImage(NEWS_ICON) }
  const tray = new Tray(plain)
  return new MenuBar({
    tray: {
      setAttention: (attention) => tray.setImage(attention ? icons[attention] : plain),
      setToolTip: (text) => tray.setToolTip(text),
      onClick: (listener) => {
        tray.on('click', listener)
        tray.on('right-click', listener)
      },
      popUp: (template) => tray.popUpContextMenu(Menu.buildFromTemplate(mobile ? [mobile.item(), { type: 'separator' }, ...template] : template)),
      destroy: () => tray.destroy(),
    },
    state,
    onRead,
    dots: menuDots(),
    actions: {
      session: (key) => deepLinks.showPlace(key),
      // A notification's session Orbit no longer lists still brings Orbit forward, where the bell lists it.
      link: (href) => {
        try {
          deepLinks.follow(href)
        } catch (err) {
          console.warn(`[orbit] the menu bar could not open ${href}: ${errorMessage(err)}`)
          deepLinks.show()
        }
      },
      settings: (section) => deepLinks.showPlace(settingsPlace(section)),
      // The menu lists the update only once one is downloaded; a failure to restart is logged, and Orbit shown.
      installUpdate: async () => {
        try {
          const current = updater()
          if (current) {
            // Focusing Orbit would cancel an already confirmed restart when idle.
            if (current.restartRequestedVersion) return
            await current.install()
            return
          }
          console.warn('[orbit] the menu bar could not restart into the update: updates are off in this launch')
        } catch (err) {
          console.warn(`[orbit] the menu bar could not restart into the update: ${errorMessage(err)}`)
        }
        deepLinks.show()
      },
      show: () => void deepLinks.show(),
      markRead,
      quit: () => app.quit(),
    },
    log: (message) => console.error(message),
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// orbit:// links: `orbit://session/<provider>/<nativeRef>` shows that session's thread. The listener is added while
// the module loads, before ready, so a link that launches Orbit is not lost (Electron's docs: one added on ready misses
// it); links open once the launch above has the database and the window.
const deepLinks = new DeepLinks()
app.on('open-url', (event, url) => {
  event.preventDefault()
  deepLinks.open(url)
})
// A second launch on the real data root quits (the lock above): its link opens here, or this window comes forward
// (nothing once Orbit quits: deepLinks is closed). A dev launch's retried requests for the lock come here too; only its
// first counts.
app.on('second-instance', (_event, argv, _cwd, data) => {
  if (isLockRetry(data)) return
  const url = linkInArgv(argv)
  if (url) deepLinks.open(url)
  else deepLinks.show()
})
trustedHandle(NAVIGATE_PENDING_CHANNEL, () => deepLinks.take())

/** Links held since launch open now; run by launchInOrder right after openOrbit, once IPC and the window exist. */
function linksReady(): undefined {
  // Only a launch on the real data root claims the scheme; smoke, tests and acceptance leave it alone. A dev launch
  // registers the Electron binary with this app's path, as Electron's docs do it. macOS hands a scheme only to an app
  // whose Info.plist declares it, so a false return is said, not swallowed.
  if (MANAGES_USER_HOOKS) {
    const entry = process.argv[1]
    const registered =
      process.defaultApp && entry
        ? app.setAsDefaultProtocolClient(ORBIT_SCHEME, process.execPath, [resolve(entry)])
        : app.setAsDefaultProtocolClient(ORBIT_SCHEME)
    if (!registered) console.warn(`[orbit] could not register as the ${ORBIT_SCHEME}:// handler; links to sessions will not open Orbit`)
  }
  const linkWindow = (win: BrowserWindow) => ({
    isMinimized: () => win.isMinimized(),
    restore: () => win.restore(),
    focus: () => win.focus(),
    webContents: { send: (channel: string) => sendToTrustedRenderer(win.webContents, channel) },
  })
  deepLinks.ready({
    resolve: (link) => resolveLink(db, link),
    window: () => {
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
      return win ? linkWindow(win) : null
    },
    createWindow: () => {
      createWindow()
      const win = BrowserWindow.getAllWindows()[0]
      if (!win) throw new Error('no window opened')
      return linkWindow(win)
    },
    log: (message) => console.warn(message),
  })
}
