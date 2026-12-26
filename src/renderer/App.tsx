import { Button, Tag, Text } from '@orbit/design-system'
import { createPortal } from 'react-dom'
import { Settings as SettingsIcon } from 'lucide-react'
import { pluginKey, type InstalledPlugin } from '../shared/plugins/install'
import type { SessionRef } from '../shared/thread'
import type { ProjectNotice } from '../shared/plugins/projects'
import { matchesPluginAccess, useHomeReferences } from './plugins/homeReferences'
import { PluginSurface } from './plugins/PluginSurface'
import { createSessionExtensions } from './plugins/SessionExtensions'
import { isAutomationProvider, isProvider, type ChangeEvent, type OrbitBridge, type OutsideRow } from '../shared/types'
import { errorMessage } from '../shared/errors'
import { SideVisits } from './board/sideVisits'
import { Board, useBoardOrder, usePreviousFold, type BoardProps } from './board/Board'
import { PreviousPosition } from './board/PreviousWork'
import { useHomeSky } from './board/HomeSky'
import { useHostFilter } from './board/HostFilter'
import { OpenExternal, OpenLink } from './openExternal'
import { SessionLinkCheck, SessionNames } from './sessionNames'
import { parseOrbitUrl, type OrbitLink } from '../shared/orbitLinks'
import { ImageViewer } from './thread/LocalImages'
import { ClaudeVersionProvider } from './composer/claudeVersion'
import { ScreenshotProvider } from './composer/Screenshots'
import { GoneFolders } from './composer/FolderSet'
import { CommandList, FileList } from './composer/useSlashMenu'
import type { BoardFocus } from './board/Board'
import { cardSelector } from './board/boardCards'
import { captureCard, savedLap } from './board/useVictoryLap'
import { useFamilyDone } from './board/useFamilyDone'
import { WorktreeConfirm } from './board/WorktreeConfirm'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode, Ref, RefObject } from 'react'
import { boardCardKey, childPinKey, compareBoardRows, groupCardKey, sessionCardKey, sessionPinKey } from '../shared/board'
import { familyMembers, rowTitle, sideSessionsUnder } from '../shared/outside'
import { openTaskCounts } from '../shared/todos'
import { SCHEDULE_KEY } from '../shared/schedule'
import { joinParagraphs } from '../shared/text'
import { HomeTasks } from './board/HomeTasks'
import { ForYou } from './foryou/ForYou'
import { submittedDefinition, useManagedList } from './agents/ManagedAgents'
import { agentNotices, linkedWaits } from './agents/overview'
import type { PortableDefinition } from '../shared/portableAgents'
import { LOCAL } from './composer/ComposerShell'
import { Agents, type AgentsProps } from './agents/Agents'
import { activeShiftWorkers, linkedShiftWorkers, managedActivity, shiftWorkers } from './agents/running'
import { Shifts } from './shifts/Shifts'
import { defaultShiftFolder, useShiftsState } from './shifts/useShifts'
import { Sites } from './sites/Sites'
import type { SiteSession } from '../shared/sites'
import { SearchButton, SearchContext } from './search/SearchButton'
import type { SearchTarget } from './search/Search'
import { featureTarget } from './search/featureTargets'
import type { CapabilityDestination } from '../shared/capabilities'
import { NotificationBell } from './NotificationBell'
import { DelegationControls, useDelegationControls } from './composer/DelegationPicker'
import { isSettingsSection, SettingsPage, type SettingsSection } from './settings/SettingsPage'
import { readSchedule, SYSTEM_TZ } from './settings/ScheduleSettings'
import { useSolarSystemBackground } from './settings/SolarSystemBackgroundSetting'
import { UpdateBadge } from './UpdateBadge'
import { SetupPage } from './setup/SetupPage'
import { setupPage, setupState } from '../shared/agents'
import { Covered, SetupCovers } from './state/covered'
import { AgentsProvider, useAgents } from './state/useAgents'
import { useBridgeRead } from './state/useBridgeRead'
import { DotProvider } from './state/useDot'
import { ModelsProvider } from './state/useModels'
import { OpenRouterProvider } from './state/useOpenRouter'
import { sameData } from './state/shareRows'
import { useOrbit } from './state/useOrbit'
import { useToday } from './state/useToday'
import { HistoryButtons } from './tabs/HistoryButtons'
import { useSignals, Signals } from './state/signals'
import { AppearanceButton } from './AppearanceButton'
import { NavTabs } from './tabs/NavTabs'
import { PinnedRow } from './tabs/PinnedRow'
import { pinnedTabs } from './tabs/pinnedTabs'
import { readHomeFolder, readPermission, SessionComposer } from './composer/SessionComposer'
import type { ComposerMode, ShiftTarget } from './composer/SessionComposer'
import { sessionKey } from '../shared/thread'
import { draftFor, moveDraft, newDraft, updateDraft, useDrafts } from './composer/drafts'
import { useStartingChoice } from './composer/send'
import type { Draft } from './composer/drafts'
import { SessionSubagents } from './thread/SubagentsPanel'
import { Breadcrumb, type Crumb } from './tabs/Breadcrumb'
import { ThreadView } from './thread/ThreadView'
import { useAppliedThemes } from './theme/core/appearance'
import { UsageCorner } from './usage/UsageCorner'
import { UsageProvider } from './usage/useUsage'
import { WeekHoursProvider } from './usage/useWeekHours'
import { useSessionVoiceOn, VoiceProvider } from './voice/VoiceProvider'
import { InlineNamesProvider } from './links/InlineNames'
import { LinkHost } from './links/LinkedWork'
import { cancelPendingLink, requestOpenLink } from './links/LinkActions'
import type { Choice, Meeting } from './links/directory'
import { Plan } from './plan/Plan'
import type { SideCardOrder } from './plan/AttentionRows'
import { PlanMeetingContextToggle } from './plan/PlanMeetingContext'
import type { ReplyTarget, PlanDraftHandler } from './plan/WorkflowState'
import { usePlanLinks } from './plan/usePlanLinks'
import { usePendingReminders } from './links/usePendingReminders'
import { type View, PLAN, BOARD, hasComposer, sessionView, shiftRunView, SHIFTS, viewFromKey, viewKey } from './views'
import { inertWhen } from './inert'
import { PROVIDER_TRAITS } from '../shared/providerTraits'
import composerStyles from './composer/SessionComposer.module.css'
import styles from './App.module.css'

/** The fixture bridge marks itself; checked here so the fixture module stays out of the production bundle. */
const isFixture = (b: OrbitBridge) => (b as { fixture?: unknown }).fixture === true
const workScheduleChanged = (event: ChangeEvent) =>
  event.kind === 'settings' && event.key === SCHEDULE_KEY

export function App({ bridge = window.orbit }: { bridge?: OrbitBridge }) {
  if (!bridge) {
    return (
      <main className={styles.missing}>
        <Text variant="body-md" tone="secondary">
          The Orbit bridge did not load. Restart the app.
        </Text>
      </main>
    )
  }
  return (
    // The model picker and the Fast toggle read the installed Claude Code version through it (fast mode on some models
    // needs a recent enough CLI).
    <ClaudeVersionProvider read={bridge.claudeVersion}>
      <AgentsProvider bridge={bridge}>
        {/* The new-session pickers, setup and Settings > Experimental read the ChatGPT dot's status through it. */}
        <DotProvider bridge={bridge}>
          {/* The pickers and Settings > Providers read OpenRouter's key, spend and Show through it. */}
          <OpenRouterProvider bridge={bridge}>
            {/* Pickers and Settings read the models main discovered, and Chad's checklist of them, from one place. */}
            <ModelsProvider bridge={bridge}>
              {/* The composers' `/` and `@` menus list commands and files through them. The usage corner and Settings
                  share one read of the week's hours and one of provider usage. */}
              <CommandList.Provider value={bridge.commands.list}>
                <FileList.Provider value={bridge.files.list}>
                  {/* The composers' extra folder chips: which are gone, after a send or save failed. */}
                  <GoneFolders.Provider value={bridge.sessions.goneFolders}>
                    <WeekHoursProvider bridge={bridge}>
                      <UsageProvider bridge={bridge}>
                        <ScreenshotProvider bridge={bridge}>
                          <Shell bridge={bridge} />
                        </ScreenshotProvider>
                      </UsageProvider>
                    </WeekHoursProvider>
                  </GoneFolders.Provider>
                </FileList.Provider>
              </CommandList.Provider>
            </ModelsProvider>
          </OpenRouterProvider>
        </DotProvider>
      </AgentsProvider>
    </ClaudeVersionProvider>
  )
}

const HIDDEN: CSSProperties = { visibility: 'hidden' }
/** A covered layer: still mounted and laid out, but unseen and inert. */
const coverProps = (on: boolean) => (on ? { style: HIDDEN, ...inertWhen(true) } : {})

/**
 * A page that scrolls over a prompt box on its bottom edge. Each box has its own draft.
 * `dockRef` is the box's dock, for a page that puts text in it and focuses it.
 */
function StartDock({
  mode,
  draft,
  voice,
  placeholder = 'Ask Claude, Codex, Gemini or Copilot to do anything',
  dockRef,
  blocked,
  backdrop,
  composerContext,
  children,
}: {
  mode: ComposerMode
  draft: Draft
  voice: OrbitBridge
  placeholder?: string
  blocked?: string
  dockRef?: Ref<HTMLDivElement>
  backdrop?: ReactNode
  composerContext?: ReactNode
  children: ReactNode
}) {
  // Reuse the composer element when only the page changes. The composer still follows its draft and contexts.
  const composer = useMemo(
    () => <SessionComposer mode={mode} blocked={blocked} placeholder={placeholder} draft={draft} voice={voice} />,
    [mode, blocked, placeholder, draft, voice],
  )
  return (
    <div className={styles.boardView}>
      {backdrop}
      <div className={styles.boardScroll}>{children}</div>
      <div ref={dockRef} className={composerStyles.dock}>
        <div className={styles.measure}>{composerContext}{composer}</div>
      </div>
    </div>
  )
}

function AgentPortfolio({ bridge, ...props }: AgentsProps & { bridge: OrbitBridge }) {
  const readWorkZone = useCallback(async () => (await readSchedule(bridge.settings)).timeZone, [bridge.settings])
  const workZone = useBridgeRead(bridge.onChange, readWorkZone, workScheduleChanged) ?? SYSTEM_TZ
  return <Agents {...props} bridge={bridge} timeZone={workZone} />
}

function focusDock(dock: RefObject<HTMLDivElement>) {
  requestAnimationFrame(() => {
    const box = dock.current?.querySelector('textarea')
    if (!box) return
    box.focus()
    box.setSelectionRange(box.value.length, box.value.length)
  })
}

const Tasks = memo(ForYou)

/** Keep the covered list mounted at its scroll position. Only derive details for a visible revision. */
function useRunningDetails<K, T>(visible: boolean, key: K, read: () => T, initial: T): T {
  const last = useRef<{ key: K; value: T }>()
  const result = visible && last.current?.key !== key ? { key, value: read() } : last.current
  useLayoutEffect(() => { last.current = result }, [result])
  return result ? result.value : initial
}

/** Keep equivalent view data stable when its source changes. */
function useSharedData<T>(value: T): T {
  const previous = useRef(value)
  const shared = sameData(previous.current, value) ? previous.current : value
  useLayoutEffect(() => { previous.current = shared }, [shared])
  return shared
}

function Shell({ bridge }: { bridge: OrbitBridge }) {
  const [sessionCrumbs, setSessionCrumbs] = useState<HTMLDivElement | null>(null)
  const [voiceBar, setVoiceBar] = useState<HTMLDivElement | null>(null)
  // The Settings section showing; null while Settings is closed. The gear opens General, the bell's All release notes
  // and the menu bar's release notifications Release notes, and a sending notice (the bell's, the menu bar's or the
  // desktop's) the page that turns it off.
  const [settingsSection, setSettingsSection] = useState<SettingsSection | 'schedule' | null>(null)
  const [capabilityLanding, setCapabilityLanding] = useState<View | SettingsSection | null>(null)
  const agentsHome = useRef<(after?: () => void) => void>(null)
  const leaveAgents = useCallback((go: () => void) => {
    if (agentsHome.current) agentsHome.current(go)
    else go()
  }, [])
  const orbit = useOrbit(bridge, {
    onObject: requestOpenLink,
    onSessionLink: leaveAgents,
    onVisit: () => {
      cancelPendingLink()
      setSettingsSection(null)
      // A newer message hit in the same session also supersedes a pending terminal request.
      setCapabilityLanding(target => typeof target === 'object' && target?.kind === 'session' ? null : target)
    },
    onSettings: (section) => {
      cancelPendingLink()
      if (isSettingsSection(section)) setSettingsSection(section)
      else console.warn(`[orbit] ignored a link to Settings > ${section}: no such page`)
    },
  })
  // Setup covers the content area until a preferred agent is chosen or one is installed, and on a first run until its
  // Continue; the tab strip waits under it.
  const agents = useAgents()
  const startChoice = useStartingChoice()
  const investigate = bridge.portable?.managed?.investigate
  const setup = setupState(agents.detected, agents.stored)
  const setupShown = setupPage(setup, agents.detected, agents.onboarded)
  const asking = setupShown !== null
  // With a preferred agent stored the board opens at once, and setup covers it only if detection then asks for it; a
  // fresh install waits for detection.
  const findingAgents = !agents.detected && !isProvider(agents.stored)
  // What the content area says while its view cannot show: a session opened before main's launch had checked
  // the runs open at the last quit waits for that (orbit.awaitsLaunch), a fresh install for the installed agents. The
  // board and Tasks show at once, from what that quit left. There is nothing to say before the first lists are in.
  const waitingFor = orbit.awaitsLaunch ? 'Checking runs from last time' : findingAgents ? 'Looking for installed agents' : null
  // The view mounts under setup, hidden, as under Settings: one already on screen keeps an unsent draft, and a fresh
  // install's composers follow the preferred agent, so a new session starts on the one setup stores.
  const viewReady = orbit.ready && !findingAgents && !orbit.awaitsLaunch
  useAppliedThemes(bridge)
  // Held here, not in the board, so returning to the board from another view neither re-reads it nor flashes expanded.
  const previousFold = usePreviousFold(bridge.settings)
  const solarSystemBackground = useSolarSystemBackground(bridge.settings)
  const homeSky = useHomeSky(solarSystemBackground.ready && solarSystemBackground.enabled)
  // Held here too, so a return to the board from a session finds its cards where they were.
  const boardOrder = useBoardOrder()
  const sideCardOrder = useRef<SideCardOrder>(new Map())
  const [previousPosition] = useState(() => new PreviousPosition())
  // Home's unsent message (its text and attached files), kept here so opening a card or another page and coming back
  // finds it in the box.
  const [homeDraft] = useState(newDraft)
  const [planDraft] = useState(newDraft)
  const planRequest = useRef<{ text: string; destination: ReplyTarget }>()
  const planDock = useRef<HTMLDivElement>(null)
  const [meetings, setMeetings] = useState<Meeting[]>([])
  const [linkedMeeting, setLinkedMeeting] = useState<string>()
  const [planError, setPlanError] = useState<string>()
  const [agentDraft] = useState(newDraft)
  const editorBlocked = useRef(false)
  const reviewDefinition = useRef<(definition: PortableDefinition) => void>(null)
  const agentDock = useRef<HTMLDivElement>(null)
  // Distinct jobs can have identical safe descriptions. Keep their keys out of the prompt.
  const lastMigration = useRef<string | null>(null)
  const draftAgent = useCallback((text: string, sourceKey: string) => {
    if (lastMigration.current !== sourceKey || !agentDraft.text.split(/\n\s*\n/).includes(text)) {
      lastMigration.current = sourceKey
      updateDraft(agentDraft, { text: joinParagraphs(agentDraft.text, text) })
    }
    focusDock(agentDock)
  }, [agentDraft])
  // The Tasks tab's prompt box's, likewise; a task's play button puts its text here.
  const [tasksDraft] = useState(newDraft)
  const tasksDock = useRef<HTMLDivElement>(null)
  // A task's play button: its text into the Tasks prompt box (after what is there, as a paragraph of its own, unless one
  // of the box's paragraphs already is it), then the box takes focus with the caret at the end, ready to send or add to.
  const startTask = useCallback(
    (text: string) => {
      const before = tasksDraft.text
      const held = before.split(/\n\s*\n/).some((paragraph) => paragraph.trim() === text.trim())
      if (!held) updateDraft(tasksDraft, { text: before.trim() ? `${before.trimEnd()}\n\n${text}` : text })
      focusDock(tasksDock)
    },
    [tasksDraft],
  )
  // Each session's unsent reply, likewise, for a return from another session, card or page.
  const threadDrafts = useDrafts()
  // Held replies can move a session while another view is open. The active thread also follows voice.
  useEffect(() => bridge.onChange((event) => {
    if (event.kind !== 'thread' || !event.movedTo || event.key === sessionKey(event.movedTo)) return
    moveDraft(threadDrafts, event.key, sessionKey(event.movedTo))
  }), [bridge, threadDrafts])
  // The host filter, kept here so the board, Sites and a search landing share it.
  const hostFilter = useHostFilter()
  const { host, setHost } = hostFilter
  const { layout, view } = orbit
  // Command K opens search (in the top strip, or at the navigation row's end in the left layout).
  const openSearch = useRef<() => void>(null)
  // The local day, turned at midnight even when no follow-up changes, so the count moves with the day.
  const today = useToday()
  const { select, startSession, viewSession } = orbit
  const { folders, chooseFolder, checkFolder } = bridge.sessions
  // Add to a shift from a box that starts work: Open Shifts under the box after it.
  const shiftTarget = useMemo<ShiftTarget>(
    () => ({ shifts: bridge.shifts, onOpenShifts: () => void select(SHIFTS) }),
    [bridge.shifts, select],
  )
  // What Home's and Tasks' prompt boxes send with: each starts a new session.
  const startMode = useMemo(() => ({
    kind: 'start',
    onStart: startSession,
    folders,
    chooseFolder,
    checkFolder,
    settings: bridge.settings,
    shift: shiftTarget,
  } satisfies ComposerMode), [startSession, folders, chooseFolder, checkFolder, bridge.settings, shiftTarget])
  const interviewMode = useMemo(() => ({
    kind: 'start',
    interview: true,
    onStart: async (input, voice) => {
      const definition = !input.images?.length && submittedDefinition(input.text)
      if (definition) {
        if (!reviewDefinition.current) throw new Error('Open Agents to review this definition.')
        reviewDefinition.current(definition)
        return LOCAL
      }
      if (input.provider === 'copilot' || !PROVIDER_TRAITS[input.provider].local) throw new Error('Choose Claude, Codex or Gemini to start an interview.')
      if (editorBlocked.current) throw new Error('Save or close the current draft before starting an interview.')
      return startSession({ ...input, agentInterview: true }, voice)
    },
    folders,
    chooseFolder,
    settings: bridge.settings,
  } satisfies ComposerMode), [startSession, folders, chooseFolder, bridge.settings])
  const taskCounts = useMemo(() => openTaskCounts(orbit.todos, today), [orbit.todos, today])
  const [showHomeTasks, setShowHomeTasks] = useState(false)
  const { projection, boardRevision } = orbit
  const { rows: boardRows, families, now, byRun, nameRevision } = projection
  // Each link looks up its card. Streamed steps leave the link-name context alone.
  const sessionName = useMemo(() => (link: OrbitLink) => projection.sessionName(link),
    [projection, nameRevision])
  // One clock for board placement and the Agents badge. Hidden windows catch up on show.
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined
    const advance = () => projection.clock(Date.now(), !document.hidden)
    const onVisibility = () => {
      clearInterval(timer)
      advance()
      if (!document.hidden) timer = setInterval(advance, 60_000)
    }
    onVisibility()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [projection])
  const plan = usePlanLinks(bridge.links, projection.sourceRun, boardRevision, { draft: planDraft, meetings })
  const planMode = useMemo(() => ({
    ...startMode,
    onStart: (input, voice) => {
      const request = planRequest.current
      return startSession(voice ? input : plan.withMeetingContext(input), voice, (id, continued) => {
        const destination = request?.text.trim() === input.text.trim() ? request.destination : undefined
        plan.started(id, destination, continued)
        if (request === planRequest.current) planRequest.current = undefined
      })
    },
  } satisfies ComposerMode), [startSession, startMode, plan.started, plan.withMeetingContext])
  const planText = useCallback<PlanDraftHandler>((text, url, request, onDiscard, onSubmit) => {
    setPlanError(undefined)
    if (url) {
      const link = parseOrbitUrl(url)
      const row = link && projection.byCard.get(sessionCardKey(link.provider, link.ref))
      if (!row) {
        setPlanError('This session is unavailable. Choose another before drafting.')
        return false
      }
      const ref = { type: row.kind, id: row.id }
      const target = draftFor(threadDrafts, sessionKey(ref))
      if (target.sending || target.text.trim() || target.files.length) {
        setPlanError('The destination has an unsent draft. Review it before adding this request.')
        return false
      }
      updateDraft(target, { text })
      target.onDiscard = onDiscard
      target.onSubmit = onSubmit
      void viewSession(ref)
      return
    }
    if (planDraft.text.trim() || planDraft.sending || planDraft.files.length) {
      setPlanError('Review your current Plan draft before preparing another.')
      focusDock(planDock)
      return false
    }
    const followUp = request && 'followUp' in request
    planRequest.current = request && !followUp ? { text, destination: request } : undefined
    plan.stageFollowUp(followUp ? request.followUp : undefined)
    updateDraft(planDraft, { text })
    focusDock(planDock)
  }, [planDraft, plan.stageFollowUp, projection, threadDrafts, viewSession])
  const familyDone = useFamilyDone(families, orbit.setRowDone)
  const refreshShifts = useRef<() => Promise<void>>(null)
  const shifts = useShiftsState(bridge, refreshShifts)
  const refreshAgents = async () => {
    // Provider discovery also refreshes desktop schedules. Read the final standing snapshot after it.
    const rows = orbit.refreshRunningRows()
    const [, rowErrors, shiftError] = await Promise.all([
      orbit.refreshStanding(rows),
      rows,
      refreshShifts.current?.().catch((err: unknown) => "Couldn't read shifts: " + errorMessage(err)),
    ])
    return shiftError ? [...(rowErrors ?? []), shiftError] : rowErrors
  }
  const managedList = useManagedList(bridge, view.kind === 'agents')
  const { attention } = managedList
  const noticeRuns = useMemo(() => new Set(Object.values(attention).flatMap(agent => agent.runs)), [attention])
  const { background, managed } = projection
  const waitingAgents = useSharedData(useMemo(() => linkedWaits(noticeRuns, byRun, managed, now),
    [noticeRuns, byRun, managed, boardRevision, now]))
  const notices = useSharedData(useMemo(() => agentNotices(attention, orbit.standing, waitingAgents),
    [attention, orbit.standing, waitingAgents]))
  // The card a viewed session sits on, for its tabs: refreshed as the board's rows change.
  const viewedId = view.kind === 'session' ? view.ref.id : null
  // Keep one measurement for the visit, including replies that change the thread
  // reference and detours through its side sessions. Never reuse it for another card.
  const openedCard = useRef<{ key: string; id: string; origin: ReturnType<typeof captureCard> } | null>(null)
  useLayoutEffect(() => {
    if (view.kind !== 'session') openedCard.current = null
  }, [view.kind])
  const rememberCard = (row: { id: string; cardKey?: string; parentId?: string | null }) => {
    if (view.kind !== 'board') return
    // A waiting side session opens from its parent's card. Search hits can lack a card key.
    const top = row.cardKey && !row.parentId ? row : projection.familyOf(row.id)?.row
    if (!top?.cardKey) return
    const key = boardCardKey(orbit.boardLayout, top.cardKey)
    const card = document.querySelector<HTMLElement>(`[data-home-board] ${cardSelector({ cardKey: key })}`)
    if (card) openedCard.current = { key, id: top.id, origin: captureCard(card) }
  }
  const viewRow = (row: Pick<OutsideRow, 'kind' | 'id'>) => {
    rememberCard(row)
    void viewSession({ type: row.kind, id: row.id })
  }
  // A session just started from a card's thread view, until the board lists it: the card's panel show it as pending.
  const [joining, setJoining] = useState<{ id: string; top: string; title: string } | null>(null)
  const [openedFrom, setOpenedFrom] = useState<{ destination: View; name: string; sessionId: string; retained?: string[] } | null>(null)
  const retained = openedFrom?.retained
  const { family, pending } = useSharedData(useMemo(() => {
    const own = viewedId
      ? retained?.length ? projection.retainedFamily(viewedId, retained) : projection.familyOf(viewedId)
      : null
    if (own || !joining || joining.id !== viewedId) return { family: own, pending: null }
    return { family: projection.familyOf(joining.top), pending: { id: joining.id, title: joining.title } }
  }, [projection, families, viewedId, joining, retained, boardRevision]))
  // The breadcrumb also names tracked sessions that aged off the board.
  const viewedRow = viewedId ? projection.row(viewedId) : undefined
  const [sideVisits] = useState(() => new SideVisits())
  const rememberThread = useCallback((id: string, href: string | null) => {
    const link = href && parseOrbitUrl(href)
    sideVisits.record(id, viewedRow?.cardKey ?? (link ? sessionCardKey(link.provider, link.ref) : undefined), family?.row.cardKey)
  }, [sideVisits, viewedRow?.cardKey, family?.row.cardKey])
  const sessionTitle = viewedRow ? rowTitle(viewedRow) : joining && joining.id === viewedId ? joining.title : undefined
  // Costs follow the board family. Reviews also reach an older parent reopened from history.
  const sideCosts = useMemo(() => (family && viewedId ? sideSessionsUnder(family, viewedId).map((r) => r.cost) : undefined), [family, viewedId])
  const sideReviews = useSharedData(useMemo(() => viewedId
    ? projection.reviewsUnder(viewedId).map((row) => ({ id: row.id, title: rowTitle(row) }))
    : [], [projection, boardRows, viewedId]))
  // The open session as its card holds it; none while it is pending (just started, not listed yet).
  const viewedMember = family && viewedId ? familyMembers(family).find((m) => m.row.id === viewedId) : undefined
  // A direct pin still points to the same child if its parent leaves the board or its own card joins a group.
  const directPinKey = viewedRow && childPinKey(viewedRow.cardKey)
  const pinKey = viewedRow && sessionPinKey(orbit.boardLayout, viewedRow)
  const pinGroup = orbit.boardLayout.groups.find((g) => groupCardKey(g.id) === pinKey)

  // Select the exact pin first, then the card or group containing the session.
  const pins = useMemo(() => pinnedTabs(projection.familiesForPins(), orbit.boardLayout), [projection, families, orbit.boardLayout])
  const shownKey = viewKey(view)
  const pinnedSelected = directPinKey && orbit.boardLayout.pinned.includes(directPinKey)
    ? directPinKey
    : pins.find((p) => p.card.kind !== 'child' && p.selects.includes(shownKey))?.card.key ?? null
  // Settings covers the content area while the view under it stays mounted, hidden: an unsent draft, its attachments
  // and a live voice conversation are all still there on Back. Only an explicit visit dismisses Settings.
  const settingsOpen = settingsSection !== null
  useLayoutEffect(() => { if (settingsOpen) cancelPendingLink() }, [settingsOpen])
  const delegation = useDelegationControls(bridge, setSettingsSection)
  const openReleaseNotes = useCallback(() => setSettingsSection('releases'), [])
  // A session opened from elsewhere (the bell) shows: Settings goes even when it was over that same session.
  const dismissSettings = useCallback(() => setSettingsSection(null), [])
  // Settings or setup over the content area: the view under it stays laid out, only unseen.
  const covered = settingsOpen || asking
  const showRunning = view.kind === 'agents' && projection.visible && viewReady && !covered
  const runningBackground = useRunningDetails(showRunning, background.revision, () => background.details(compareBoardRows), [])
  const workers = useRunningDetails(showRunning, shifts?.active, () => shifts ? activeShiftWorkers(shifts.active) : [], [])
  // The run index changes in place with board rows. Clock ticks alone leave worker links intact.
  const shiftInputs = useMemo(() => [workers, byRun] as const, [workers, byRun, boardRows])
  const linkedWorkers = useSharedData(useRunningDetails(showRunning, shiftInputs, () => linkedShiftWorkers(...shiftInputs), []))
  const runningShifts = useRunningDetails(showRunning, linkedWorkers, () => shiftWorkers(linkedWorkers), [])
  const running = useMemo(() => runningShifts.length ? [...runningBackground, ...runningShifts] : runningBackground,
    [runningBackground, runningShifts])
  const managedWork = useRunningDetails(showRunning, projection.managedRevision,
    () => managedActivity([...managed.values()].sort((a, b) => compareBoardRows(a.row, b.row))), undefined)
  const signals = useSignals(bridge, viewedRow, orbit.currentVisit)
  const { references, receiveReferences, clearReferences } = useHomeReferences()
  const [proposal, setProposal] = useState<Extract<ProjectNotice, {kind:'compose'}> | null>(null)
  const pluginDrafts = useDrafts()
  const [plugins, setPlugins] = useState<InstalledPlugin[] | null>(null)
  const [shortcut, setShortcut] = useState<{ plugin: string; version: string; session: SessionRef } | null>(null)
  useEffect(() => {
    let active = true
    let revision = 0
    const read = () => {
      const current = ++revision
      void bridge.plugins.list().then((list) => {
        if (active && current === revision) setPlugins(list.filter(plugin => plugin.enabled && (!plugin.manifest.grants ||
          plugin.trust?.status === 'local' || plugin.trust?.status === 'signed')))
      }).catch(() => {
        if (active && current === revision) setPlugins([])
      })
    }
    const unsubscribe = bridge.onChange(event => {
      if (event.kind !== 'plugins') return
      if (event.source) {
        setShortcut(old => old?.plugin === event.source ? null : old)
        clearReferences(event.source)
        setProposal(old => old?.source === event.source ? null : old)
      }
      read()
    })
    read()
    return () => { active = false; unsubscribe() }
  }, [bridge, clearReferences])
  const findPlugin = (key: string) => plugins?.find(plugin => pluginKey(plugin.source) === key)
  const selectedPlugin = view.kind === 'plugin' ? findPlugin(view.plugin) : undefined
  const pluginAvailable = (key: string) => !!findPlugin(key)
  const back = orbit.navigate(-1, pluginAvailable)
  const forward = orbit.navigate(1, pluginAvailable)
  const history = useRef({ back, forward })
  useLayoutEffect(() => { history.current = { back, forward } })
  const returnHome = useCallback((source: 'visit' | 'replace' = 'visit') => {
    void orbit.select(BOARD, null, source).then(() => requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('[aria-label="Navigation"] [role="tab"][aria-selected="true"]')?.focus()
    }))
  }, [orbit.select])
  useEffect(() => {
    if (view.kind === 'plugin' && plugins && !selectedPlugin && !covered) returnHome('replace')
  }, [view.kind, plugins, selectedPlugin, covered, returnHome])
  useEffect(() => {
    if (view.kind !== 'plugin') setShortcut(null)
  }, [view.kind])
  useEffect(() => bridge.pluginSurface?.onProjects?.(notice => {
    if (notice.kind === 'revoked' || notice.kind === 'connectionChanged') {
      clearReferences(notice.source)
      setProposal(old => old?.source === notice.source ? null : old)
      return
    }
    if (covered || !selectedPlugin || !matchesPluginAccess(selectedPlugin, notice)) return
    if (notice.kind === 'labels') receiveReferences(notice)
    if (notice.kind === 'open') {
      setOpenedFrom({ destination: view, name: selectedPlugin.manifest.contributes.tabs[0].label,
        sessionId: notice.session.id, retained: notice.retained })
      void orbit.viewSession(notice.session)
    }
    if (notice.kind === 'close') returnHome()
    if (notice.kind === 'compose') setProposal(notice)
  }), [bridge, selectedPlugin, covered, view, clearReferences, receiveReferences, orbit.viewSession, returnHome])
  useEffect(() => {
    if (!matchesPluginAccess(selectedPlugin, proposal)) setProposal(null)
  }, [selectedPlugin, proposal])
  const openShortcut = useCallback((plugin: InstalledPlugin, row: OutsideRow) => {
    const key = pluginKey(plugin.source)
    setShortcut({ plugin: key, version: plugin.manifest.version, session: { type: row.kind, id: row.id } })
    void select({ kind: 'plugin', plugin: key })
  }, [select])
  const sessionExtensions = useMemo(() => createSessionExtensions(plugins, references, openShortcut, reference => {
    void bridge.pluginSurface.openReference(reference).catch(() => clearReferences(reference.source))
  }), [bridge, clearReferences, openShortcut, plugins, references])

  // Back and Escape hand focus back to the gear, which the page's controls held.
  const gearRef = useRef<HTMLButtonElement>(null)
  const closeSettings = useCallback(() => {
    setSettingsSection(null)
    gearRef.current?.focus()
  }, [])

  // A pinned group with nobody waiting opens the board on its card; a new focus object flashes it again.
  const [boardFocus, setBoardFocus] = useState<BoardFocus | null>(null)
  // A send starts sessions with the permission Home's prompt box last used, read when the dialog opens.
  const readSendPermission = useCallback(() => readPermission(bridge.settings), [bridge.settings])
  // Its default folder falls back to the one Home's prompt box remembers.
  const readSendFolder = useCallback(() => readHomeFolder(bridge.settings), [bridge.settings])
  // Only titles that Tasks displays can invalidate the page.
  const taskRuns = useMemo(() => new Set(orbit.todos.flatMap((t) => [t.sent?.runId, t.source?.runId])), [orbit.todos])
  const tasksShown = view.kind === 'for-you'
  const reminders = usePendingReminders(bridge, tasksShown && !covered)
  const titles = useSharedData(useMemo(() => Object.fromEntries(tasksShown
    ? [...taskRuns].flatMap(id => {
      const row = id && projection.sourceRun(id)
      return row ? [[row.id, rowTitle(row)] as const] : []
    })
    : []), [tasksShown, projection, orbit.sessionRows, taskRuns]))
  const runTitle = useCallback((id: string) => Object.hasOwn(titles, id) ? titles[id]! : null, [titles])
  const taskShift = useMemo(() => ({ ...shiftTarget, folder: () => defaultShiftFolder(bridge) }), [shiftTarget, bridge])
  const openRun = useCallback((id: string) => void viewSession({ type: 'run', id }), [viewSession])
  const openOnHome = useCallback((id: string) => {
    setBoardFocus({ cardKey: groupCardKey(id) })
    void select(BOARD)
  }, [select])
  const dismissTodo = useCallback((id: string) => orbit.closeTodo(id, 'dismissed'), [orbit.closeTodo])
  // A task, site or agent picked in search: its tab shows, and that tab lands on its row (a new object lands again).
  const [landing, setLanding] = useState<SearchTarget | null>(null)
  const clearLanding = useCallback(() => setLanding(null), [])
  const mainRef = useRef<HTMLElement>(null)
  const openCapability = useCallback((destination: CapabilityDestination) => {
    const target = featureTarget(destination)
    if (target.kind === 'settings') {
      setLanding(null)
      setCapabilityLanding(target.setup)
      setSettingsSection(target.setup)
      return
    }
    leaveAgents(() => {
      setLanding(null)
      setSettingsSection(null)
      // Focus the control without launching a shell. Home lets the user pick a session with a folder.
      if (target.kind === 'terminal' && view.kind === 'session') {
        setCapabilityLanding(view)
        return
      }
      const next = target.kind === 'view' ? target.view : BOARD
      setCapabilityLanding(next)
      void select(next)
    })
  }, [leaveAgents, select, view])
  const terminalTarget = typeof capabilityLanding === 'object' && capabilityLanding?.kind === 'session'
  const finishTerminalFocus = useCallback((result: 'focused' | 'no-folder' | 'error') => {
    setCapabilityLanding(result === 'no-folder' ? BOARD : null)
    if (result === 'no-folder') void select(BOARD)
  }, [select])
  useEffect(() => {
    if (!capabilityLanding) return
    if (terminalTarget) {
      if (settingsOpen || viewKey(capabilityLanding) !== shownKey) setCapabilityLanding(null)
      return
    }
    const reached = typeof capabilityLanding === 'string'
      ? settingsSection === capabilityLanding
      : !settingsOpen && shownKey === viewKey(capabilityLanding)
    if (!reached) return
    setCapabilityLanding(null)
    // Tasks can take focus on arrival itself. Otherwise focus the surface the palette just opened.
    if (document.activeElement === document.body) mainRef.current?.focus({ preventScroll: true })
  }, [capabilityLanding, terminalTarget, settingsSection, settingsOpen, shownKey])
  // Whether the landing's tab has shown since it was picked: leaving the tab after that lets a landing it never made go,
  // so a later visit does not jump to it (its list still unread, or never read).
  const landingReached = useRef(false)
  const showTarget = useCallback((target: SearchTarget) => {
    setSettingsSection(null)
    landingReached.current = false
    setLanding(target)
    void select(viewFromKey(target.view))
  }, [select])
  const openAgent = useCallback((key: string) => showTarget({ view: 'agents', key }), [showTarget])
  const openTask = useCallback((key: string) => showTarget({ view: 'for-you', key }), [showTarget])
  const landOn = (target: SearchTarget) => leaveAgents(() => {
    // A site the host filter hides shows again with every host, as a focused board card does; one it shows keeps it.
    if (target.provider && host !== null && target.provider !== host) setHost(null)
    showTarget(target)
  })
  useEffect(() => {
    if (!landing) return
    if (view.kind === landing.view) landingReached.current = true
    else if (landingReached.current) setLanding(null)
  }, [view.kind, landing])
  const landingOn = (target: SearchTarget['view']) => (landing?.view === target ? landing : null)
  // A session a row points at (an agent's job, a site's publisher): its thread.
  const navigateObject = ({ address, landing }: Choice) => leaveAgents(() => {
    if ('url' in address) return
    const key = landing ?? address.objectKey
    setSettingsSection(null)
    switch (address.kind) {
      case 'agent': return openAgent(key)
      case 'task': return openTask(key)
      case 'reminder': return openTask('reminder:' + key)
      case 'site': setHost(null); return showTarget({ view: 'sites', key })
      case 'meeting':
        setLinkedMeeting(key)
        return void select(PLAN)
      case 'shift': return void select(shiftRunView(key))
      case 'group':
        if (key.startsWith('session:')) return openOnHome(key.slice(8))
        if (key.startsWith('site:')) { setHost(null); return showTarget({ view: 'sites', key }) }
        if (key.startsWith('agent:')) return openAgent(key)
        if (key.startsWith('task:')) return openTask(key)
        if (key.startsWith('shift:')) {
          landingReached.current = false
          setLanding({ view: 'shifts', key })
          void select(SHIFTS)
        }
    }
  })
  const goToSession = ({ ref }: Pick<SiteSession, 'ref'>) => void orbit.viewSession(ref)
  // A run's brief on the Shifts tab, from a card's shift line, a thread's strip or an item's row in Running now.
  const viewShift = (shiftRunId: string) => {
    setSettingsSection(null)
    void orbit.select(shiftRunView(shiftRunId))
  }
  // A session opened from a plugin or shift keeps its first breadcrumb while viewing the same card, including its sides.
  const backToSource =
    openedFrom && view.kind === 'session' && (view.ref.id === openedFrom.sessionId || (family !== null && familyMembers(family).some((m) => m.row.id === openedFrom.sessionId)))
      ? openedFrom
      : null
  useEffect(() => {
    if (openedFrom && !backToSource) setOpenedFrom(null)
  }, [openedFrom, backToSource])
  // Show the origin, then the card's top session, then the side session on screen.
  const sessionLevels = (): Crumb[] => {
    const from = backToSource
      ? { label: backToSource.name, onOpen: () => void orbit.select(backToSource.destination) }
      : { label: 'Home', onOpen: () => void orbit.select(BOARD) }
    const here = { label: sessionTitle ?? 'Session' }
    if (!family || viewedId === family.row.id) return [from, here]
    const top = family.row
    return [from, { label: rowTitle(top), onOpen: () => viewRow(top) }, here]
  }
  // An item's session (always a run Orbit drives) from its run's line or brief.
  const openShiftSession = (shiftRunId: string, name: string, runId: string) => {
    setOpenedFrom({ destination: shiftRunView(shiftRunId), name, sessionId: runId })
    void orbit.viewSession({ type: 'run', id: runId })
  }
  const openPinned = (key: string) => {
    setSettingsSection(null)
    const pin = pins.find((p) => p.card.key === key)
    if (!pin) return
    if (pin.opens) {
      if (pin.opens.kind === 'session') rememberCard(pin.opens.ref)
      void orbit.select(pin.opens)
      return
    }
    setBoardFocus({ cardKey: key })
    void orbit.select(BOARD)
  }

  // Marking done consults the latest families, even when the open session has not changed.
  const markDone = useRef(familyDone.setDone)
  useLayoutEffect(() => { markDone.current = familyDone.setDone })
  // Keep voice and its composer mounted without rebroadcasting voice context on every board update.
  const sessionPane = useMemo(() => view.kind === 'session' && (
    <div className={styles.threadView}>
      <div className={styles.threadBody}>
        {/* Voice talks to the session on screen and outlives its thread view, which remounts when a reply moves it. */}
        <VoiceProvider
          bridge={bridge}
          session={view.ref}
          startedBy={orbit.intent?.voice ?? null}
          onStartedBy={orbit.consumeIntent}
        >
          {voiceBar && createPortal(<VoiceNotice />, voiceBar)}
          <SessionSubagents
            // Reset family-specific panel state without remounting the thread when a parent ages off the board.
            familyKey={family ? viewKey(sessionView({ type: family.row.kind, id: family.row.id })) : viewKey(view)}
            sidebarOpen={orbit.sessionSidebarOpen}
            onSidebarOpenChange={orbit.setSessionSidebarOpen}
            bridge={bridge}
            session={view.ref}
            provider={viewedRow?.provider ?? null}
            visit={orbit.openedVisit}
            breadcrumb={{ levels: sessionLevels(), into: sessionCrumbs }}
            topSession={family}
            sides={family?.children}
            pending={pending}
            activeSideId={family && viewedId !== family.row.id ? (viewedId ?? null) : null}
            onShowSession={(id) => {
              const row = family && (id === null ? family.row : family.children.find((c) => c.row.id === id)?.row)
              if (row) void viewSession({ type: row.kind, id: row.id })
            }}
          >
            {(openJob) => (
              <ThreadView
                key={viewKey(view)}
                onOpenJob={openJob}
                bridge={bridge}
                sessionRef={view.ref}
                onVisit={rememberThread}
                onTerminalFocus={terminalTarget && viewKey(capabilityLanding) === shownKey ? finishTerminalFocus : undefined}
                visit={orbit.currentVisit}
                opened={orbit.opened}
                searchMessage={orbit.intent?.searchMessage}
                onSearchMessageHandled={orbit.consumeIntent}
                drafts={threadDrafts}
                sideCosts={sideCosts}
                sideReviews={sideReviews}
                shift={{
                  link: viewedRow?.shift ?? null,
                  onView: viewShift,
                  onOpenShifts: () => void select(SHIFTS),
                }}
                wideDefault={orbit.threadWidth === 'wide'}
                onShow={(ref) => void select(sessionView(ref), null, view.ref)}
                // New Child Session starts under the card's top session, so it joins this card's panel. A card
                // whose top keeps one conversation of its own (the dot) takes none: no button, no `/clear`.
                parent={family && !PROVIDER_TRAITS[family.row.provider].oneConversation ? { type: family.row.kind, id: family.row.id } : null}
                parentTitle={family ? rowTitle(family.row) : null}
                onStarted={(ref, title, voice, top) => {
                  setJoining({ id: ref.id, top, title })
                  void select(sessionView(ref), voice ? { voice } : null)
                }}
                // The check marks the session on screen, never another on its card. Marking the card's top
                // session done goes back to the board once saved; a side session's stays on its thread, as
                // reopening does.
                card={
                  family && viewedMember && pinKey
                    ? {
                        done: viewedMember.placement.done,
                        // The dot is never done (sessionPlacement), so it shows no check.
                        onSetDone:
                          !PROVIDER_TRAITS[viewedMember.row.provider].oneConversation
                            ? (done) => markDone.current(viewedMember.row, done, viewedId === family.row.id
                                ? (rows) => {
                                    const lap = savedLap(family.row, orbit.boardLayout, rows)
                                    const source = openedCard.current
                                    const origin = source && (source.key === lap.target || source.id === lap.id) ? source.origin : undefined
                                    void select(BOARD, { victoryLap: { ...lap, origin, column: family.placement.column } })
                                  }
                                : undefined)
                            : undefined,
                        pinTitle: pinGroup?.label,
                        // Pinned as the board keeps it: by its card's key, or by its own from before it was
                        // grouped. Unpinning clears both, so the thread can always undo what it shows.
                        pinned: orbit.boardLayout.pinned.includes(pinKey) || Boolean(pinGroup && orbit.boardLayout.pinned.includes(viewedMember.row.cardKey)),
                        onPin: async (pinned) => {
                          await orbit.board.pin(pinKey, pinned)
                          if (!pinned && pinGroup && orbit.boardLayout.pinned.includes(viewedMember.row.cardKey)) {
                            await orbit.board.pin(viewedMember.row.cardKey, false)
                          }
                        },
                      }
                    : null
                }
              />
            )}
          </SessionSubagents>
        </VoiceProvider>
      </div>
    </div>
  ), [
    bridge, view, select, viewSession, orbit.intent, orbit.consumeIntent, orbit.openedVisit, orbit.currentVisit,
    orbit.opened, orbit.threadWidth, orbit.board, orbit.boardLayout, voiceBar, sessionCrumbs, threadDrafts,
    orbit.sessionSidebarOpen, orbit.setSessionSidebarOpen, terminalTarget, capabilityLanding, shownKey, finishTerminalFocus,
    family, pending, viewedRow, rememberThread, sessionTitle, backToSource, sideCosts, sideReviews, pinKey, pinGroup,
  ])
  const footer = !hasComposer(view)
  const usageCorner = useMemo(() => <UsageCorner hidden={covered} footer={footer} onSchedule={() => setSettingsSection('schedule')} />, [covered, footer])

  // Command K (Control K off the Mac) opens search from anywhere in the window.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        // Another dialog (a rename, a preview) keeps the keyboard; search waits for it to close.
        if (asking || e.isComposing || e.defaultPrevented || document.querySelector('[role="dialog"]')) return
        e.preventDefault()
        openSearch.current?.()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [asking])

  const searchBar = <SearchButton openGlobalRef={openSearch} scope={view.kind === 'agents' ? 'agents' : undefined} />

  const controls = (
    <>
      {isFixture(bridge) && (
        <Tag color="warning">
          Fixture data
        </Tag>
      )}
      <AppearanceButton settings={bridge.settings} />
      <NotificationBell bridge={bridge} agents={notices} onAgent={openAgent} onAllReleaseNotes={openReleaseNotes} onSettings={setSettingsSection} onSessionOpened={dismissSettings} onInstallUpdate={orbit.installUpdate} />
      {/* The gear opens Settings, or, while Settings shows, goes back. */}
      <Button
        ref={gearRef}
        hierarchy="ghost"
        size="sm"
        iconOnly
        startIcon={<SettingsIcon />}
        aria-label="Settings"
        aria-pressed={settingsOpen}
        onClick={() => setSettingsSection((open) => (open === null ? 'general' : null))}
      />
    </>
  )

  // An action's error (a tab that would not close) shows on whichever page is in front, Settings included, as does a
  // rail fold or width that could not be saved (the rail is back as it was) or read, while the rail shows or Settings
  // (with its Left nav row) does.
  const railError = layout === 'left' || settingsOpen ? (orbit.railLabelsError ?? orbit.railWidthError) : null
  const shellError = orbit.error ?? (view.kind === 'plan' ? planError ?? plan.error : undefined) ?? railError ?? signals.error ?? orbit.sessionSidebarError
  // After it, the same way, why a worktree just removed left its merged branch on the remote: news, not an error.
  const shellLines = (
    <>
      {shellError && (
        <Text variant="body-sm" tone="system-destructive" role="alert" className={styles.error}>
          {shellError}
        </Text>
      )}
      {orbit.remoteLeft.map((why) => (
        <Text key={why} variant="body-sm" tone="secondary" role="status" className={styles.notice}>
          {why}
        </Text>
      ))}
    </>
  )

  const sessionCards = {
    families, now, order: boardOrder, layout: orbit.boardLayout, board: orbit.board,
    onOpenOutside: orbit.openOutside, onSetRowDone: familyDone.setDone,
    onRenameRow: orbit.renameRow, onViewSession: viewRow, onViewShift: viewShift,
    onApprove: (approval) => approval.source === 'outside'
      ? bridge.approvals.answer(approval.id, 'allow')
      : bridge.pending.answer(approval.id, { kind: 'approval', decision: 'accept' }),
    sessionExtensions,
  } satisfies BoardProps
  const linkDirectory = { bridge, orbit, shifts, meetings }
  return (
    // Ticket chips and links in agent messages open through the bridge (web pages, and files for message links); a
    // failure shows on the error line.
    <OpenExternal.Provider value={orbit.openExternal}>
    <OpenLink.Provider value={orbit.openLink}>
    <DelegationControls.Provider value={delegation}>
    <Signals.Provider value={signals.value}>
    <SessionLinkCheck.Provider value={bridge.isDismissedSessionLink}>
    <SessionNames.Provider value={sessionName}>
    <InlineNamesProvider data={linkDirectory}>
      {/* While setup shows, dialogs (rendered under document.body, outside the inert parts) and Settings' Escape stand down. */}
      <SetupCovers.Provider value={asking}>
        <SearchContext.Provider value={{
          search: bridge.search,
          cancelSearch: bridge.cancelSearch,
          today,
          boardRows,
          todos: orbit.todos,
          standing: orbit.standing,
          sites: orbit.sites,
          onOpenSession: (session) => leaveAgents(() => {
            rememberCard(session)
            void viewSession({ type: session.kind, id: session.id }, session.message)
          }),
          onLand: landOn,
          onOpenCapability: openCapability,
        }}>
        {/* An agent's image thumbnails, on any page, open full size here; inside SetupCovers, so the viewer stands down too. */}
        <LinkHost data={linkDirectory} navigate={navigateObject} />
        <ImageViewer>
        <div className={styles.shell} data-layout={layout} data-show-footer={viewReady && !covered || undefined}>
          <div className={styles.strip} {...inertWhen(asking)}>
            <NavTabs
              // A session's thread is the board's child: the Home tab stays lit while it shows. No tab is lit under
              // Settings.
              view={settingsOpen ? null : view.kind === 'session' ? BOARD : view}
              plugins={plugins?.map((plugin) => ({ key: pluginKey(plugin.source), label: plugin.manifest.contributes.tabs[0].label }))}
              forYouCount={taskCounts.due}
              agentsNeedingYou={notices.length}
              layout={layout}
              labels={layout === 'top' ? orbit.topLabels : orbit.railLabels}
              railWidth={orbit.railWidth}
              onRailWidth={orbit.setRailWidth}
              onRailLabels={orbit.setRailLabels}
              onSelect={(next) => {
                setSettingsSection(null)
                setShortcut(null)
                if (next.kind === 'agents' && view.kind === 'agents') {
                  agentsHome.current?.()
                  return
                }
                leaveAgents(() => void orbit.select(next))
              }}
              controls={controls}
              notice={<UpdateBadge bridge={bridge} onInstall={orbit.installUpdate} />}
              search={layout === 'top' && searchBar}
            />
          </div>
          {familyDone.confirm}
          <WorktreeConfirm kept={orbit.keptWorktree} onKeep={orbit.keepWorktree} onRemove={orbit.removeWorktree} />
          <div className={styles.pane}>
            <div className={styles.strip} {...inertWhen(asking)}>
              <PinnedRow
                bridge={bridge}
                start={
                  <HistoryButtons
                    back={settingsOpen ? dismissSettings : back && (() => leaveAgents(() => history.current.back?.()))}
                    forward={settingsOpen ? null : forward && (() => leaveAgents(() => history.current.forward?.()))}
                    blocked={asking}
                  />
                }
                pins={pins}
                blocked={asking}
                trail={!covered && (
                  view.kind === 'sites' ? <Breadcrumb levels={[{ label: 'Sites' }]} /> :
                  (view.kind === 'session' || view.kind === 'agents') && <div ref={setSessionCrumbs} className={styles.strip} />
                )}
                selected={settingsOpen ? null : pinnedSelected}
                onOpen={key => leaveAgents(() => openPinned(key))}
                onMove={(key, beforeKey) => void orbit.movePin(key, beforeKey)}
                onUnpin={(key) => void orbit.unpin(key)}
                // The top strip holds search in the top layout; the rail has no room for it, so it stays here.
                end={layout === 'left' && searchBar}
              />
              {/* Settings covers the thread while voice stays on. Keep its notice with the navigation. */}
              <div ref={setVoiceBar} aria-live="polite" />
            </div>
            <main className={styles.area} ref={mainRef} tabIndex={-1}>
              {/* The view stays laid out under Settings, only unseen: its scroll, drafts and voice are as they were on Back. */}
              <Covered.Provider value={covered}>
                <div className={styles.content} {...coverProps(covered)}>
                  {!covered && shellLines}
                  {!viewReady ? (
                    waitingFor && (
                      <Text variant="body-sm" tone="tertiary" className={styles.checking}>
                        {waitingFor}
                      </Text>
                    )
                  ) : view.kind === 'plugin' ? (
                    selectedPlugin && !covered && proposal && matchesPluginAccess(selectedPlugin, proposal) ? (
                      <StartDock key={proposal.id} draft={draftFor(pluginDrafts, proposal.source + ':' + proposal.approvalRevision + ':' + proposal.target)} voice={bridge} mode={{
                        ...startMode, shift: undefined, pluginDraft: true,
                        onStart: async input => {
                          await startSession({ ...input, pluginDraftId: proposal.id })
                          setProposal(current => current?.id === proposal.id ? null : current)
                        },
                      }}>
                        <section className={styles.measure} aria-label="Review plugin context">
                          <Button size="sm" hierarchy="ghost" onClick={() => setProposal(null)}>Back to {selectedPlugin.manifest.name}</Button>
                          <h2>{proposal.title}</h2>
                          <p>Review the reference text from {selectedPlugin.manifest.name}. Orbit will include it with your instructions when you send.</p>
                          <pre style={{ whiteSpace:'pre-wrap', overflowWrap:'anywhere' }}>{proposal.context}</pre>
                        </section>
                      </StartDock>
                    ) : selectedPlugin && !covered && (
                      <PluginSurface
                        key={view.plugin + ':' + selectedPlugin.manifest.version}
                        api={bridge.pluginSurface}
                        plugin={view.plugin}
                        label={selectedPlugin.manifest.name}
                        session={shortcut?.plugin === view.plugin && shortcut.version === selectedPlugin.manifest.version ? shortcut.session : undefined}
                        onReturn={(ref) => {
                          setShortcut(null)
                          if (ref) void orbit.viewSession(ref)
                          else returnHome()
                        }}
                      />
                    )
                  ) : view.kind === 'plan' ? (
                    <StartDock key="plan" mode={planMode} draft={planDraft} voice={bridge} dockRef={planDock}
                      composerContext={<PlanMeetingContextToggle draft={planDraft} context={plan.meetingContext} />}
                      blocked={plan.meeting === undefined ? 'Loading your day…' : undefined}>
                      <Plan directory={linkDirectory} bridge={bridge} {...sessionCards} sideOrder={sideCardOrder}
                        onComposerMeeting={plan.onComposerMeeting} meetingId={linkedMeeting} onMeetings={setMeetings} meeting={plan.meeting ?? null}
                        onMeeting={item => { if (item !== undefined) setLinkedMeeting(undefined); plan.onMeeting(item) }}
                        attach={plan.attach} followUp={plan.followUp} setAttach={plan.setAttach} onDraft={planText} onTaskError={setPlanError} />
                    </StartDock>
                  ) : view.kind === 'for-you' ? (
                    <StartDock key="tasks" mode={startMode} draft={tasksDraft} voice={bridge} dockRef={tasksDock}>
                      <Tasks
                        briefing={bridge.dot?.briefing}
                        reminders={reminders}
                        counts={taskCounts}
                        todos={orbit.todos}
                        suggestions={orbit.suggestions}
                        today={today}
                        onCreate={orbit.createTodo}
                        onUpdate={orbit.updateTodo}
                        onClose={orbit.closeTodo}
                        onReopen={orbit.reopenTodo}
                        onUndo={orbit.undoTodo}
                        onOpenSource={orbit.openTodoSource}
                        onAccept={orbit.acceptSuggestion}
                        onDismiss={orbit.dismissSuggestion}
                        onDismissTodo={dismissTodo}
                        onDeleteTodo={orbit.removeTodo}
                        paused={orbit.forYouPaused}
                        onTell={orbit.tellForYou}
                        voice={bridge}
                        onResume={orbit.resumeForYou}
                        taskGroups={orbit.taskGroups}
                        passRate={orbit.passRate}
                        onCreateGroup={orbit.createTaskGroup}
                        onRenameGroup={orbit.renameTaskGroup}
                        onSetGroupFolder={orbit.setTaskGroupFolder}
                        onSetGroupExtraFolders={orbit.setTaskGroupExtraFolders}
                        onReloadGroups={orbit.reloadTaskGroups}
                        extraFolderDefaults={orbit.taskExtraFolderDefaults}
                        onSetExtraFolderDefaults={orbit.setTaskExtraFolderDefaults}
                        onDissolveGroup={orbit.dissolveTaskGroup}
                        onMove={orbit.moveTodo}
                        onGroupSimilar={orbit.groupSimilar}
                        onUndoBatch={orbit.undoTaskBatch}
                        onScreen={orbit.screenTaskGroup}
                        onPreviewSend={orbit.previewTaskSend}
                        onSend={orbit.sendTaskGroup}
                        sendChoice={startChoice}
                        readPermission={readSendPermission}
                        readFolder={readSendFolder}
                        folders={bridge.sessions.folders}
                        chooseFolder={bridge.sessions.chooseFolder}
                        shift={taskShift}
                        runTitle={runTitle}
                        onOpenRun={openRun}
                        onStartTask={startTask}
                        onOpenOnHome={openOnHome}
                        focus={orbit.listsReady ? landingOn('for-you') : null}
                        onFocused={clearLanding}
                      />
                    </StartDock>
                  ) : view.kind === 'agents' ? (
                    <StartDock
                      key="agents"
                      mode={interviewMode}
                      draft={agentDraft}
                      voice={bridge}
                      dockRef={agentDock}
                      placeholder="Describe the work you want to hand off"
                    >
                      <AgentPortfolio
                        homeRef={agentsHome}
                        trail={sessionCrumbs}
                        reviewRef={reviewDefinition}
                        blockedRef={editorBlocked}
                        bridge={bridge}
                        onDraft={draftAgent}
                        onInvestigate={investigate && isAutomationProvider(startChoice.provider) ? async (ref, id) => {
                          openRun(await investigate(ref, id, startChoice))
                        } : undefined}
                        standing={orbit.standing}
                        errors={orbit.standingErrors}
                        byRun={byRun}
                        outsideRow={projection.sourceOutside}
                        byCard={projection.byCard}
                        managedWork={managedWork}
                        managedList={managedList}
                        running={running}
                        now={now}
                        onRefresh={refreshAgents}
                        onOpen={orbit.openStanding}
                        onGoTo={goToSession}
                        onViewShift={viewShift}
                        focus={landingOn('agents')}
                        onFocused={clearLanding}
                      />
                    </StartDock>
                  ) : view.kind === 'sites' ? (
                    <Sites
                      sites={orbit.sites}
                      errors={orbit.sitesErrors}
                      host={host}
                      onHost={setHost}
                      now={now}
                      fetching={orbit.sitesFetching}
                      onRefresh={orbit.refreshSites}
                      onOpen={orbit.openSite}
                      onGoTo={goToSession}
                      onChangeTitle={orbit.changeSiteTitle}
                      onChangeAddress={orbit.changeSiteAddress}
                      layout={orbit.siteLayout}
                      groupsUnreadable={orbit.siteGroupsUnreadable}
                      groups={orbit.siteGroups}
                      focus={landingOn('sites')}
                      onFocused={clearLanding}
                    />
                  ) : view.kind === 'shifts' ? (
                    <Shifts
                      focus={landingOn('shifts')}
                      onFocused={clearLanding}
                      bridge={bridge}
                      state={shifts}
                      selectedRunId={view.runId}
                      now={now}
                      onSelectRun={(runId) => void orbit.select(runId ? shiftRunView(runId) : SHIFTS)}
                      onOpenSession={(run, item) => item.runId !== null && openShiftSession(run.id, run.name, item.runId)}
                      onOpenSettings={() => setSettingsSection('shifts')}
                    />
                  ) : view.kind === 'session' ? (
                    sessionPane
                  ) : (
                    <StartDock key="board" backdrop={homeSky} mode={startMode} draft={homeDraft} voice={bridge}>
                      <Board
                        {...sessionCards}
                        victoryLap={orbit.intent?.victoryLap}
                        fold={previousFold}
                        tasks={{
                          selected: showHomeTasks,
                          select: setShowHomeTasks,
                          count: taskCounts.yours + taskCounts.agent + taskCounts.check,
                          content: (
                            <HomeTasks
                              counts={taskCounts}
                              todos={orbit.todos}
                              groups={orbit.taskGroups}
                              today={today}
                              onOpen={openTask}
                              onClose={orbit.closeTodo}
                            />
                          ),
                        }}
                        previousPosition={previousPosition}
                        sideVisits={sideVisits}
                        focus={orbit.listsReady ? boardFocus : null}
                        onFocused={() => setBoardFocus(null)}
                        hostFilter={hostFilter}
                      />
                    </StartDock>
                  )}
                </div>
              </Covered.Provider>
              {/* Usage in the view's empty bottom-right corner, over it and not scrolled with it; on a page with no composer, a
                  row under it. Hidden, not unmounted, under Settings or setup, so it is there at once on Back. */}
              {viewReady && usageCorner}
              {settingsSection !== null && (!asking || agents.onboarded) && (
                // Recovery keeps Settings mounted. First-run Settings waits for setup to finish writing its defaults.
                <div className={styles.settingsLayer} {...coverProps(asking)}>
                  {shellLines}
                  <SettingsPage
                    onChange={bridge.onChange}
                    navigation={orbit}
                    solarSystemBackground={solarSystemBackground}
                    settings={bridge.settings}
                    tracker={bridge.tracker}
                    chooseTrackerFolder={bridge.sessions.chooseFolder}
                    approvalHook={bridge.approvalHook}
                    chrome={bridge.chrome}
                    phone={bridge}
                    voice={bridge.voice}
                    storage={bridge.storage}
                    updates={bridge}
                    releaseNotes={bridge.releaseNotes}
                    plugins={bridge}
                    onInstallUpdate={orbit.installUpdate}
                    section={settingsSection === 'schedule' ? 'shifts' : settingsSection}
                    focusSchedule={settingsSection === 'schedule'}
                    onSection={setSettingsSection}
                    onBack={closeSettings}
                  />
                </div>
              )}
              {/* Setup covers the view (and Settings) the way Settings covers the view. */}
              {setupShown && (
                <div className={styles.setupLayer}>
                  {shellLines}
                  <SetupPage saveSchedule={bridge.shifts.saveSchedule} approvalHook={bridge.approvalHook} inApplications={bridge.inApplications} state={setupShown} settings={bridge.settings} navigation={orbit} />
                </div>
              )}
            </main>
          </div>
        </div>
        </ImageViewer>
        </SearchContext.Provider>
      </SetupCovers.Provider>
    </InlineNamesProvider>
    </SessionNames.Provider>
    </SessionLinkCheck.Provider>
    </Signals.Provider>
    </DelegationControls.Provider>
    </OpenLink.Provider>
    </OpenExternal.Provider>
  )
}

function VoiceNotice() {
  const on = useSessionVoiceOn()
  return on ? (
    <Text variant="body-sm" tone="secondary" className={styles.voiceNotice}>
      Leaving this session ends voice. Any work in progress continues.
    </Text>
  ) : null
}
