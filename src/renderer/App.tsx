import { Button, Tag, Text } from '@orbit/design-system'
import { createPortal } from 'react-dom'
import { Settings as SettingsIcon } from 'lucide-react'
import { pluginKey, type InstalledPlugin } from '../shared/plugins/install'
import type { SessionRef } from '../shared/thread'
import type { ProjectNotice } from '../shared/plugins/projects'
import { matchesPluginAccess, useHomeReferences } from './plugins/homeReferences'
import { PluginSurface } from './plugins/PluginSurface'
import { SessionExtensions } from './plugins/SessionExtensions'
import { isProvider, type OrbitBridge, type OutsideRow } from '../shared/types'
import { Board, useBoardOrder, usePreviousFold } from './board/Board'
import { useHostFilter } from './board/HostFilter'
import { OpenExternal, OpenLink } from './openExternal'
import { SessionNames } from './sessionNames'
import type { OrbitLink } from '../shared/orbitLinks'
import { ImageViewer } from './thread/LocalImages'
import { ClaudeVersionProvider } from './composer/claudeVersion'
import { ScreenshotProvider } from './composer/Screenshots'
import { GoneFolders } from './composer/FolderSet'
import { CommandList, FileList } from './composer/useSlashMenu'
import type { BoardFocus } from './board/Board'
import { useFamilyDone } from './board/useFamilyDone'
import { WorktreeConfirm } from './board/WorktreeConfirm'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode, Ref } from 'react'
import { boardCardKey, boardFamilies, childPinKey, groupCardKey, oneRowPerCard, sessionCardKey } from '../shared/board'
import { familyMembers, familyOf, rowTitle, sideSessionsUnder } from '../shared/outside'
import { sectionTodos } from '../shared/todos'
import { ForYou } from './foryou/ForYou'
import { Agents } from './agents/Agents'
import { liveRunningAgents, runningNow, shiftWorkers } from './agents/running'
import { Shifts } from './shifts/Shifts'
import { defaultShiftFolder, useShiftsState } from './shifts/useShifts'
import { Sites } from './sites/Sites'
import type { SiteSession } from '../shared/sites'
import { SearchBar } from './search/Search'
import type { SearchTarget } from './search/Search'
import { NotificationBell } from './NotificationBell'
import { DelegationControls, useDelegationControls } from './composer/DelegationPicker'
import { SettingsPage, type SettingsSection } from './SettingsPage'
import { UpdateBadge } from './UpdateBadge'
import { SetupPage } from './setup/SetupPage'
import { setupPage, setupState } from '../shared/agents'
import { Covered, SetupCovers } from './state/covered'
import { AgentsProvider, useAgents } from './state/useAgents'
import { DotProvider } from './state/useDot'
import { ModelsProvider } from './state/useModels'
import { OpenRouterProvider } from './state/useOpenRouter'
import { useOrbit } from './state/useOrbit'
import { useToday } from './state/useToday'
import { HistoryButtons } from './tabs/HistoryButtons'
import { useSignals, Signals } from './state/signals'
import { NavTabs } from './tabs/NavTabs'
import { PinnedRow } from './tabs/PinnedRow'
import { pinnedTabs } from './tabs/pinnedTabs'
import { readHomeFolder, readPermission, SessionComposer } from './composer/SessionComposer'
import type { ComposerMode, ShiftTarget } from './composer/SessionComposer'
import { sessionKey } from '../shared/thread'
import { draftFor, moveDraft, newDraft, updateDraft, useDrafts, useDraftValue } from './composer/drafts'
import { useStartingChoice } from './composer/send'
import type { Draft } from './composer/drafts'
import { SessionSubagents } from './thread/SubagentsPanel'
import type { Crumb } from './tabs/Breadcrumb'
import { SideSessionsLink } from './thread/SideSessionsLink'
import { ThreadView } from './thread/ThreadView'
import { useAppliedThemes } from './theme/core/appearance'
import { UsageCorner } from './usage/UsageCorner'
import { UsageProvider } from './usage/useUsage'
import { WeekHoursProvider } from './usage/useWeekHours'
import { useSessionVoiceOn, VoiceProvider } from './voice/VoiceProvider'
import { type View, BOARD, hasComposer, sessionView, shiftRunView, SHIFTS, viewFromKey, viewKey } from './views'
import { inertWhen } from './inert'
import { PROVIDER_TRAITS } from '../shared/providerTraits'
import composerStyles from './composer/SessionComposer.module.css'
import styles from './App.module.css'

/** The fixture bridge marks itself; checked here so the fixture module stays out of the production bundle. */
const isFixture = (b: OrbitBridge) => (b as { fixture?: unknown }).fixture === true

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
 * A page that scrolls over a prompt box on its bottom edge, which starts a new session (Home's and Tasks'), each box with
 * its own draft. `dockRef` is the box's dock, for a page that puts text in it and focuses it.
 */
function StartDock({
  mode,
  draft,
  voice,
  dockRef,
  children,
}: {
  mode: ComposerMode
  draft: Draft
  voice: OrbitBridge
  dockRef?: Ref<HTMLDivElement>
  children: ReactNode
}) {
  // Reuse the composer element when only the page changes. The composer still follows its draft and contexts.
  const composer = useMemo(
    () => <SessionComposer mode={mode} placeholder="Ask Claude, Codex or Gemini to do anything" draft={draft} voice={voice} />,
    [mode, draft, voice],
  )
  return (
    <div className={styles.boardView}>
      <div className={styles.boardScroll}>{children}</div>
      <div ref={dockRef} className={composerStyles.dock}>
        <div className={styles.measure}>{composer}</div>
      </div>
    </div>
  )
}

function AgentInterview({ draft, mode, voice, cancel }: {
  draft: Draft
  mode: ComposerMode
  voice: OrbitBridge
  cancel(): void
}) {
  const dock = useRef<HTMLDivElement>(null)
  const sending = useDraftValue(draft, 'sending')
  useEffect(() => {
    dock.current?.querySelector('textarea')?.focus()
  }, [])
  return (
    <div className={composerStyles.dock} ref={dock}>
      <div className={styles.measure}>
        <div className={styles.interview}>
          <Text as="h2" variant="body-emphasis-sm">What would you like your agent to do?</Text>
          <Button size="xs" hierarchy="ghost" disabled={sending} onClick={cancel}>Cancel</Button>
        </div>
        <SessionComposer
          mode={mode}
          voice={voice}
          placeholder="Describe the work you want to hand off"
          note="I’ll ask one question at a time and show you the draft before saving it."
          draft={draft}
        />
      </div>
    </div>
  )
}

function Shell({ bridge }: { bridge: OrbitBridge }) {
  const [sessionCrumbs, setSessionCrumbs] = useState<HTMLDivElement | null>(null)
  const [voiceBar, setVoiceBar] = useState<HTMLDivElement | null>(null)
  // The Settings section showing; null while Settings is closed. The gear opens General, the bell's All release notes
  // and the menu bar's release notifications Release notes.
  const [settingsSection, setSettingsSection] = useState<SettingsSection | null>(null)
  const orbit = useOrbit(bridge, { onSession: () => setSettingsSection(null), onReleaseNotes: () => setSettingsSection('releases') })
  // Setup covers the content area until a preferred agent is chosen or one is installed, and on a first run until its
  // Continue; the tab strip waits under it.
  const agents = useAgents()
  const startChoice = useStartingChoice()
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
  // Held here too, so a return to the board from a session finds its cards where they were.
  const boardOrder = useBoardOrder()
  // Home's unsent message (its text and attached files), kept here so opening a card or another page and coming back
  // finds it in the box.
  const [homeDraft] = useState(newDraft)
  const [interview, setInterview] = useState<Draft | null>(null)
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
      requestAnimationFrame(() => {
        const box = tasksDock.current?.querySelector('textarea')
        if (!box) return
        box.focus()
        box.setSelectionRange(box.value.length, box.value.length)
      })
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
  const [host, setHost] = hostFilter
  const { layout, view } = orbit
  // Command K focuses the search field (in the top strip, or at the navigation row's end in the left layout).
  const searchRef = useRef<HTMLInputElement>(null)
  // The local day, turned at midnight even when no follow-up changes, so the count moves with the day.
  const today = useToday()
  const { select, startSession } = orbit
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
  const forYouCount = useMemo(() => sectionTodos(orbit.todos, today).due.length, [orbit.todos, today])
  // The board tracks outside sessions and the runs Orbit drives side by side, one row per card.
  const boardRows = useMemo(() => oneRowPerCard([...orbit.outside, ...orbit.sessionRows]), [orbit.outside, orbit.sessionRows])
  // A session's orbit:// link in a message shows the board's name for it, found by its card key (`provider:nativeRef`).
  const sessionName = useMemo(() => {
    const names = new Map(boardRows.map((r) => [r.cardKey, rowTitle(r).trim() || null]))
    return (link: OrbitLink) => names.get(sessionCardKey(link.provider, link.ref)) ?? null
  }, [boardRows])
  // A minute tick, so cards (and their pinned tabs) age into their next column with nothing else changing.
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setTick((t) => t + 1), 60_000)
    return () => clearInterval(timer)
  }, [])
  // The board's families, computed once for the board, the pinned tabs and a viewed session's card. Pinned sessions
  // stay on the board past 30 days, so their cards keep their tabs too.
  const { families, now } = useMemo(() => {
    const at = Date.now()
    return { families: boardFamilies(boardRows, orbit.boardLayout, at), now: at }
  }, [boardRows, orbit.boardLayout, tick]) // eslint-disable-line react-hooks/exhaustive-deps
  const familyDone = useFamilyDone(families, orbit.setRowDone)
  // Shifts, read on every view: the Shifts tab shows them, and Running now lists their items at work.
  const shifts = useShiftsState(bridge)
  // Running now on the Agents tab: every background job on the board's rows, as of the same minute tick the cards use,
  // and every shift item at work. Read on every view, for the tab's count: those and the standing agents running live.
  const running = useMemo(() => [...runningNow(boardRows, now), ...shiftWorkers(boardRows, shifts?.active ?? [])], [boardRows, now, shifts])
  const agentsCount = running.length + liveRunningAgents(orbit.standing, running)
  // The card a viewed session sits on, for its tabs: refreshed as the board's rows change.
  const viewedId = view.kind === 'session' ? view.ref.id : null
  /** Opens a board row's thread (a card, its tab, or a row in its side-session list). */
  const viewRow = (row: Pick<OutsideRow, 'kind' | 'id'>) => void orbit.viewSession({ type: row.kind, id: row.id })
  // A session just started from a card's thread view, until the board lists it: the card's panel show it as pending.
  const [joining, setJoining] = useState<{ id: string; top: string; title: string } | null>(null)
  const [openedFrom, setOpenedFrom] = useState<{ destination: View; name: string; sessionId: string; retained?: string[] } | null>(null)
  const retained = openedFrom?.retained
  const { family, pending } = useMemo(() => {
    const available = retained?.length
      ? boardFamilies(boardRows, { ...orbit.boardLayout, pinned: [...orbit.boardLayout.pinned, ...retained] }, now)
      : families
    const own = viewedId ? familyOf(available, viewedId) : null
    if (own || !joining || joining.id !== viewedId) return { family: own, pending: null }
    return { family: familyOf(families, joining.top), pending: { id: joining.id, title: joining.title } }
  }, [families, viewedId, joining, retained, boardRows, orbit.boardLayout, now])
  // The open session's title for the top strip, as its tab names it: from every tracked session (one gone quiet off the
  // board too), or the prompt of one just started that is not listed yet.
  const viewedRow = useMemo(() => (viewedId ? boardRows.find((r) => r.id === viewedId) : undefined), [boardRows, viewedId])
  const sessionTitle = viewedRow ? rowTitle(viewedRow) : joining && joining.id === viewedId ? joining.title : undefined
  // What the open session's side sessions cost, which its composer adds to its own as its card does.
  const sideCosts = useMemo(() => (family && viewedId ? sideSessionsUnder(family, viewedId).map((r) => r.cost) : undefined), [family, viewedId])
  // The open session as its card holds it; none while it is pending (just started, not listed yet).
  const viewedMember = family && viewedId ? familyMembers(family).find((m) => m.row.id === viewedId) : undefined
  // A direct pin still points to the same child if its parent leaves the board or its own card joins a group.
  const directPinKey = viewedRow && childPinKey(viewedRow.cardKey)
  const pinKey = viewedRow && directPinKey && (viewedRow.parentId || viewedRow.dotTask || orbit.boardLayout.pinned.includes(directPinKey)
    ? directPinKey
    : boardCardKey(orbit.boardLayout, viewedRow.cardKey))
  const pinGroup = orbit.boardLayout.groups.find((g) => groupCardKey(g.id) === pinKey)

  // Select the exact pin first, then the card or group containing the session.
  const pins = useMemo(() => pinnedTabs(families, orbit.boardLayout), [families, orbit.boardLayout])
  const shownKey = viewKey(view)
  const pinnedSelected = directPinKey && orbit.boardLayout.pinned.includes(directPinKey)
    ? directPinKey
    : pins.find((p) => p.card.kind !== 'child' && p.selects.includes(shownKey))?.card.key ?? null
  // Settings covers the content area while the view under it stays mounted, hidden: an unsent draft, its attachments
  // and a live voice conversation are all still there on Back. Any change of view (a search hit, a link) leaves Settings
  // for it, and so does picking a tab, a pin or a hit for the view already under it.
  const settingsOpen = settingsSection !== null
  const delegation = useDelegationControls(bridge, setSettingsSection)
  const openReleaseNotes = useCallback(() => setSettingsSection('releases'), [])
  // A session opened from elsewhere (the bell) shows: Settings goes even when it was over that same session.
  const dismissSettings = useCallback(() => setSettingsSection(null), [])
  useEffect(() => setSettingsSection(null), [shownKey])
  // Settings or setup over the content area: the view under it stays laid out, only unseen.
  const covered = settingsOpen || asking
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
  const returnHome = useCallback(() => {
    void orbit.select(BOARD).then(() => requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('[aria-label="Navigation"] [role="tab"][aria-selected="true"]')?.focus()
    }))
  }, [orbit.select])
  useEffect(() => {
    if (view.kind === 'plugin' && plugins && !selectedPlugin && !covered) returnHome()
  }, [view.kind, plugins, selectedPlugin, covered, returnHome])
  useEffect(() => {
    if (view.kind !== 'plugin' || covered) setShortcut(null)
  }, [view.kind, covered])
  useEffect(() => bridge.pluginSurface?.onProjects?.(notice => {
    if (notice.kind === 'revoked') {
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
  const openShortcut = (plugin: InstalledPlugin, row: OutsideRow) => {
    const key = pluginKey(plugin.source)
    setShortcut({ plugin: key, version: plugin.manifest.version, session: { type: row.kind, id: row.id } })
    void orbit.select({ kind: 'plugin', plugin: key })
  }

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
  // The title of each run Orbit lists, for the Tasks page's Sent tags and a task's source session.
  const runTitles = useMemo(
    () => new Map(orbit.sessionRows.flatMap((r) => (r.kind === 'run' ? [[r.id, rowTitle(r)] as const] : []))),
    [orbit.sessionRows],
  )
  const runTitle = useCallback((runId: string) => runTitles.get(runId) ?? null, [runTitles])
  // A task, site or agent picked in search: its tab shows, and that tab lands on its row (a new object lands again).
  const [landing, setLanding] = useState<SearchTarget | null>(null)
  // Whether the landing's tab has shown since it was picked: leaving the tab after that lets a landing it never made go,
  // so a later visit does not jump to it (its list still unread, or never read).
  const landingReached = useRef(false)
  const landOn = (target: SearchTarget) => {
    setSettingsSection(null)
    // A site the host filter hides shows again with every host, as a focused board card does; one it shows keeps it.
    if (target.provider && host !== null && target.provider !== host) setHost(null)
    landingReached.current = false
    setLanding(target)
    void orbit.select(viewFromKey(target.view))
  }
  useEffect(() => {
    if (!landing) return
    if (view.kind === landing.view) landingReached.current = true
    else if (landingReached.current) setLanding(null)
  }, [view.kind, landing])
  const landingOn = (target: SearchTarget['view']) => (landing?.view === target ? landing : null)
  // A session a row points at (an agent's job, a site's publisher): its thread.
  const goToSession = ({ ref }: Pick<SiteSession, 'ref'>) => void orbit.viewSession(ref)
  // A run's brief on the Shifts tab, from a card's shift line, a thread's strip or an item's row in Running now.
  const viewShift = (shiftRunId: string) => {
    setSettingsSection(null)
    void orbit.select(shiftRunView(shiftRunId))
  }
  // The run whose brief opened the session on screen (an item's own). Its first breadcrumb returns to that brief while the
  // view stays on that session's card, its side sessions included; any other view drops it.

  const backToSource =
    openedFrom && view.kind === 'session' && (view.ref.id === openedFrom.sessionId || (family !== null && familyMembers(family).some((m) => m.row.id === openedFrom.sessionId)))
      ? openedFrom
      : null
  useEffect(() => {
    if (openedFrom && !backToSource) setOpenedFrom(null)
  }, [openedFrom, backToSource])
  // A session's place: where it was opened from (the shift run whose brief opened it, under its name, else Home), then its
  // card's top session, then the side session on screen.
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
      void orbit.select(pin.opens)
      return
    }
    setBoardFocus({ cardKey: key })
    void orbit.select(BOARD)
  }

  // Command K (Control K off the Mac) focuses search from anywhere in the window.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        // Another dialog (a rename, a preview) keeps the keyboard; search waits for it to close.
        if (document.querySelector('[role="dialog"]')) return
        e.preventDefault()
        searchRef.current?.focus()
        searchRef.current?.select()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // In the top strip before the update arrow (top layout), or at the navigation row's end (left layout). A layout change
  // mounts it afresh in its new place, an unsent query with it.
  const searchBar = (
    <SearchBar
      ref={searchRef}
      search={bridge.search}
      today={today}
      onOpenSession={(session) => {
        setSettingsSection(null)
        void orbit.viewSession({ type: session.kind, id: session.id })
      }}
      onLand={landOn}
    />
  )

  const controls = (
    <>
      {isFixture(bridge) && (
        <Tag color="warning">
          Fixture data
        </Tag>
      )}
      {/* The bell sits between the update arrow (the strip's notice, before these) and the gear. */}
      <NotificationBell bridge={bridge} onAllReleaseNotes={openReleaseNotes} onSessionOpened={dismissSettings} onInstallUpdate={orbit.installUpdate} />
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
  const shellError = orbit.error ?? railError ?? signals.error
  const errorLine = shellError && (
    <Text variant="body-sm" tone="system-destructive" role="alert" className={styles.error}>
      {shellError}
    </Text>
  )

  return (
    // Ticket chips and links in agent messages open through the bridge (web pages, and files for message links); a
    // failure shows on the error line.
    <OpenExternal.Provider value={orbit.openExternal}>
    <OpenLink.Provider value={orbit.openLink}>
    <DelegationControls.Provider value={delegation}>
    <Signals.Provider value={signals.value}>
    <SessionNames.Provider value={sessionName}>
      {/* While setup shows, dialogs (rendered under document.body, outside the inert parts) and Settings' Escape stand down. */}
      <SetupCovers.Provider value={asking}>
        {/* An agent's image thumbnails, on any page, open full size here; inside SetupCovers, so the viewer stands down too. */}
        <ImageViewer>
        <div className={styles.shell} data-layout={layout}>
          <div className={styles.strip} {...inertWhen(asking)}>
            <NavTabs
              // A session's thread is the board's child: the Home tab stays lit while it shows. No tab is lit under
              // Settings.
              view={settingsOpen ? null : view.kind === 'session' ? BOARD : view}
              plugins={plugins?.map((plugin) => ({ key: pluginKey(plugin.source), label: plugin.manifest.contributes.tabs[0].label }))}
              forYouCount={forYouCount}
              agentsCount={agentsCount}
              layout={layout}
              labels={layout === 'top' ? orbit.topLabels : orbit.railLabels}
              railWidth={orbit.railWidth}
              onRailWidth={orbit.setRailWidth}
              onRailLabels={orbit.setRailLabels}
              onSelect={(next) => {
                setSettingsSection(null)
                setShortcut(null)
                void orbit.select(next)
              }}
              controls={controls}
              notice={<UpdateBadge bridge={bridge} onInstall={orbit.installUpdate} />}
              search={layout === 'top' && searchBar}
              // The open session's title; none while Settings covers it.
              title={settingsOpen ? undefined : sessionTitle}
              titleTickets={settingsOpen ? undefined : viewedRow?.tickets}
              titleAside={
                family && viewedId ? (
                  <SideSessionsLink
                    // Fresh for each session: a list left open never carries over to the next one.
                    key={viewedId}
                    family={family}
                    activeId={viewedId}
                    now={now}
                    onView={viewRow}
                    onOpen={(id) => void orbit.openOutside(id)}
                    onSetDone={familyDone.setDone}
                  />
                ) : undefined
              }
            />
          </div>
          {familyDone.confirm}
          <WorktreeConfirm kept={orbit.keptWorktree} onKeep={orbit.keepWorktree} onRemove={orbit.removeWorktree} />
          <div className={styles.pane}>
            <div className={styles.strip} {...inertWhen(asking)}>
              <PinnedRow
                start={
                  <HistoryButtons
                    back={settingsOpen ? dismissSettings : orbit.navigate(-1, pluginAvailable)}
                    forward={settingsOpen ? null : orbit.navigate(1, pluginAvailable)}
                    blocked={asking}
                  />
                }
                pins={pins}
                blocked={asking}
                trail={view.kind === 'session' && !covered && <div ref={setSessionCrumbs} className={styles.strip} />}
                selected={settingsOpen ? null : pinnedSelected}
                onOpen={openPinned}
                onMove={(key, beforeKey) => void orbit.movePin(key, beforeKey)}
                onUnpin={(key) => void orbit.unpin(key)}
                // The top strip holds search in the top layout; the rail has no room for it, so it stays here.
                end={layout === 'left' && searchBar}
              />
              {/* Settings covers the thread while voice stays on. Keep its notice with the navigation. */}
              <div ref={setVoiceBar} aria-live="polite" />
            </div>
            <main className={styles.area}>
              {/* The view stays laid out under Settings, only unseen: its scroll, drafts and voice are as they were on Back. */}
              <Covered.Provider value={covered}>
                <div className={styles.content} {...coverProps(covered)}>
                  {!covered && errorLine}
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
                          setProposal(null)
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
                  ) : view.kind === 'for-you' ? (
                    <StartDock key="tasks" mode={startMode} draft={tasksDraft} voice={bridge} dockRef={tasksDock}>
                      <ForYou
                        todos={orbit.todos}
                        suggestions={orbit.suggestions}
                        today={today}
                        onCreate={orbit.createTodo}
                        onUpdate={orbit.updateTodo}
                        onClose={(id) => orbit.closeTodo(id)}
                        onReopen={orbit.reopenTodo}
                        onUndo={orbit.undoTodo}
                        onOpenSource={orbit.openTodoSource}
                        onAccept={orbit.acceptSuggestion}
                        onDismiss={orbit.dismissSuggestion}
                        onDismissTodo={(id) => orbit.closeTodo(id, 'dismissed')}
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
                        shift={{ ...shiftTarget, folder: () => defaultShiftFolder(bridge) }}
                        runTitle={runTitle}
                        onOpenRun={(runId) => void orbit.viewSession({ type: 'run', id: runId })}
                        onStartTask={startTask}
                        onOpenOnHome={(boardGroupId) => {
                          setBoardFocus({ cardKey: groupCardKey(boardGroupId) })
                          void orbit.select(BOARD)
                        }}
                        focus={landingOn('for-you')}
                        onFocused={() => setLanding(null)}
                      />
                    </StartDock>
                  ) : view.kind === 'agents' ? (
                    <div className={styles.boardView}>
                      <div className={styles.boardScroll}>
                        <Agents
                          bridge={bridge}
                          onNew={interview ? undefined : () => setInterview(newDraft())}
                          standing={orbit.standing}
                          errors={orbit.standingErrors}
                          running={running}
                          now={now}
                          onRefresh={orbit.refreshStanding}
                          onOpen={orbit.openStanding}
                          onGoTo={goToSession}
                          onViewShift={viewShift}
                          focus={landingOn('agents')}
                          onFocused={() => setLanding(null)}
                        />
                      </div>
                      {interview && (
                        <AgentInterview
                          draft={interview}
                          voice={bridge}
                          cancel={() => setInterview(null)}
                          mode={{
                            ...startMode,
                            interview: true,
                            shift: undefined,
                            checkFolder: undefined,
                            onStart: async (input, voice) => {
                              await orbit.startSession({ ...input, agentInterview: true }, voice)
                              setInterview(null)
                            },
                          }}
                        />
                      )}
                    </div>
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
                      onFocused={() => setLanding(null)}
                    />
                  ) : view.kind === 'shifts' ? (
                    <Shifts
                      bridge={bridge}
                      state={shifts}
                      selectedRunId={view.runId}
                      now={now}
                      onSelectRun={(runId) => void orbit.select(runId ? shiftRunView(runId) : SHIFTS)}
                      onOpenSession={(run, item) => item.runId !== null && openShiftSession(run.id, run.name, item.runId)}
                      onOpenSettings={() => setSettingsSection('shifts')}
                    />
                  ) : view.kind === 'session' ? (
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
                            // Reset the panel on a new family, without remounting the thread when a parent ages off the board.
                            familyKey={family ? viewKey(sessionView({ type: family.row.kind, id: family.row.id })) : viewKey(view)}
                            bridge={bridge}
                            session={view.ref}
                            provider={viewedRow?.provider ?? null}
                            visit={orbit.openedVisit}
                            breadcrumb={{ levels: sessionLevels(), into: sessionCrumbs }}
                            sides={family?.children}
                            pending={pending}
                            activeSideId={family && viewedId !== family.row.id ? (viewedId ?? null) : null}
                            onShowSession={(id) => {
                              const row = family && (id === null ? family.row : family.children.find((c) => c.row.id === id)?.row)
                              if (row) viewRow(row)
                            }}
                          >
                            {(openJob) => (
                              <ThreadView
                                key={viewKey(view)}
                                onOpenJob={openJob}
                                bridge={bridge}
                                sessionRef={view.ref}
                                visit={orbit.currentVisit}
                                opened={orbit.opened}
                                drafts={threadDrafts}
                                sideCosts={sideCosts}
                                shift={{
                                  link: viewedRow?.shift ?? null,
                                  onView: viewShift,
                                  onOpenShifts: () => void orbit.select(SHIFTS),
                                }}
                                wideDefault={orbit.threadWidth === 'wide'}
                                onShow={(ref) => void orbit.select(sessionView(ref), null, view.ref)}
                                // New Child Session starts under the card's top session, so it joins this card's panel. A card
                                // whose top keeps one conversation of its own (the dot) takes none: no button, no `/clear`.
                                parent={family && !PROVIDER_TRAITS[family.row.provider].oneConversation ? { type: family.row.kind, id: family.row.id } : null}
                                parentTitle={family ? rowTitle(family.row) : null}
                                onStarted={(ref, title, voice, top) => {
                                  setJoining({ id: ref.id, top, title })
                                  void orbit.select(sessionView(ref), voice ? { voice } : null)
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
                                            ? (done) => familyDone.setDone(viewedMember.row, done, viewedId === family.row.id ? () => void orbit.select(BOARD) : undefined)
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
                  ) : (
                    <StartDock key="board" mode={startMode} draft={homeDraft} voice={bridge}>
                      <Board
                        families={families}
                        now={now}
                        onOpenOutside={orbit.openOutside}
                        onSetRowDone={familyDone.setDone}
                        onRenameRow={orbit.renameRow}
                        onViewSession={viewRow}
                        onApprove={(approval) => approval.source === 'outside'
                          ? bridge.approvals.answer(approval.id, 'allow')
                          : bridge.pending.answer(approval.id, { kind: 'approval', decision: 'accept' })}
                        sessionExtensions={plugins?.length ? (row) =>
                          <SessionExtensions references={references} openReference={reference => {
                            void bridge.pluginSurface.openReference(reference).catch(() => clearReferences(reference.source))
                          }} plugins={plugins} row={row} onOpen={openShortcut} /> : undefined}
                        onViewShift={viewShift}
                        fold={previousFold}
                        order={boardOrder}
                        layout={orbit.boardLayout}
                        board={orbit.board}
                        focus={boardFocus}
                        onFocused={() => setBoardFocus(null)}
                        hostFilter={hostFilter}
                      />
                    </StartDock>
                  )}
                </div>
              </Covered.Provider>
              {/* Usage in the view's empty bottom-right corner, over it and not scrolled with it; on a page with no composer, a
                  row under it. Hidden, not unmounted, under Settings or setup, so it is there at once on Back. */}
              {viewReady && <UsageCorner hidden={covered} footer={!hasComposer(view) && !(view.kind === 'agents' && interview)} />}
              {settingsSection !== null && (!asking || agents.onboarded) && (
                // Recovery keeps Settings mounted. First-run Settings waits for setup to finish writing its defaults.
                <div className={styles.settingsLayer} {...coverProps(asking)}>
                  {errorLine}
                  <SettingsPage
                    navigation={orbit}
                    settings={bridge.settings}
                    approvalHook={bridge.approvalHook}
                    chrome={bridge.chrome}
                    phone={bridge}
                    voice={bridge.voice}
                    storage={bridge.storage}
                    updates={bridge}
                    releaseNotes={bridge.releaseNotes}
                    plugins={bridge}
                    onInstallUpdate={orbit.installUpdate}
                    section={settingsSection}
                    onSection={setSettingsSection}
                    onBack={closeSettings}
                  />
                </div>
              )}
              {/* Setup covers the view (and Settings) the way Settings covers the view. */}
              {setupShown && (
                <div className={styles.setupLayer}>
                  {errorLine}
                  <SetupPage inApplications={bridge.inApplications} state={setupShown} settings={bridge.settings} navigation={orbit} />
                </div>
              )}
            </main>
          </div>
        </div>
        </ImageViewer>
      </SetupCovers.Provider>
    </SessionNames.Provider>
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
