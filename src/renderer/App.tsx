import { Button, Tag, Text } from '@orbit/design-system'
import { Settings as SettingsIcon } from 'lucide-react'
import { isProvider, type OrbitBridge, type OutsideRow } from '../shared/types'
import { Board, useBoardOrder, usePreviousFold } from './board/Board'
import { HostFilter, useHostFilter } from './board/HostFilter'
import { OpenExternal, OpenLink } from './openExternal'
import { SessionNames } from './sessionNames'
import type { OrbitLink } from '../shared/orbitLinks'
import { ImageViewer } from './thread/LocalImages'
import { ClaudeVersionProvider } from './composer/claudeVersion'
import { GoneFolders } from './composer/FolderSet'
import { CommandList, FileList } from './composer/useSlashMenu'
import type { BoardFocus } from './board/Board'
import { WorktreeConfirm } from './board/WorktreeConfirm'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode, Ref } from 'react'
import { boardCardKey, boardFamilies, groupCardKey, keptOnBoard, oneRowPerCard, sessionCardKey } from '../shared/board'
import { familyMembers, familyOf, rowTitle, sideSessionsUnder } from '../shared/outside'
import { sectionTodos } from '../shared/todos'
import { ForYou } from './foryou/ForYou'
import { Agents } from './agents/Agents'
import { liveRunningAgents, runningNow, shiftWorkers } from './agents/running'
import { Shifts } from './shifts/Shifts'
import { findItem, shiftsCanStart, useShifts } from './shifts/useShifts'
import type { ShiftItemView, ShiftView } from '../shared/shifts'
import type { SessionRef } from '../shared/thread'
import { Sites } from './sites/Sites'
import type { SiteSession } from '../shared/sites'
import { SearchBar } from './search/Search'
import type { SearchTarget } from './search/Search'
import { NotificationBell } from './NotificationBell'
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
import { NavTabs } from './tabs/NavTabs'
import { PinnedRow } from './tabs/PinnedRow'
import { pinnedTabs } from './tabs/pinnedTabs'
import { FOLDER_KEY, readPermission, SessionComposer } from './composer/SessionComposer'
import type { ComposerMode } from './composer/SessionComposer'
import { newDraft, updateDraft, useDrafts } from './composer/drafts'
import { useStartingChoice } from './composer/send'
import type { Draft } from './composer/drafts'
import { familyPanelProps } from './thread/FamilyTabs'
import { SideSessionsLink } from './thread/SideSessionsLink'
import { ThreadView } from './thread/ThreadView'
import { useAppliedThemes } from './theme/core/appearance'
import { UsageCorner } from './usage/UsageCorner'
import { UsageProvider } from './usage/useUsage'
import { WeekHoursProvider } from './usage/useWeekHours'
import { VoiceProvider } from './voice/VoiceProvider'
import { BOARD, HAS_COMPOSER, sessionView, shiftView, SHIFTS, viewFromKey, viewKey } from './views'
import { inertWhen } from './inert'
import { PROVIDER_TRAITS } from '../shared/providerTraits'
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
              {/* The composers' `/` and `@` menus list commands and files through them. Every composer's hours ratio reads this week's hours
                  from one place, and the usage corner and Settings' Providers tab read usage from one place. */}
              <CommandList.Provider value={bridge.commands.list}>
                <FileList.Provider value={bridge.files.list}>
                  {/* The composers' extra folder chips: which are gone, after a send or save failed. */}
                  <GoneFolders.Provider value={bridge.sessions.goneFolders}>
                    <WeekHoursProvider bridge={bridge}>
                      <UsageProvider bridge={bridge}>
                        <Shell bridge={bridge} />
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
  return (
    <div className={styles.boardView}>
      <div className={styles.boardScroll}>{children}</div>
      <div ref={dockRef} className={styles.dock}>
        <div className={styles.measure}>
          <SessionComposer mode={mode} placeholder="Ask Claude, Codex or Gemini to do anything" draft={draft} voice={voice} />
        </div>
      </div>
    </div>
  )
}

function Shell({ bridge }: { bridge: OrbitBridge }) {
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
  // The board's host filter, kept here so it sits beside search instead of in a row of its own above the columns.
  const hostFilter = useHostFilter()
  const [host, setHost] = hostFilter
  const { layout, view } = orbit
  // Command K focuses the search field at the end of the pinned row.
  const searchRef = useRef<HTMLInputElement>(null)
  // The local day, turned at midnight even when no follow-up changes, so the count moves with the day.
  const today = useToday()
  // What Home's and Tasks' prompt boxes send with: each starts a new session.
  const startMode: ComposerMode = {
    kind: 'start',
    onStart: orbit.startSession,
    folders: bridge.sessions.folders,
    chooseFolder: bridge.sessions.chooseFolder,
    checkFolder: bridge.sessions.checkFolder,
    settings: bridge.settings,
  }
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
  // Shifts, read on every view: the tab shows while Codex can run workers or any shift is on record, cards and threads
  // link to theirs, and Running now lists their workers at work.
  const shifts = useShifts(bridge)
  const canStartShifts = shiftsCanStart(agents.detected)
  // Running now on the Agents tab: every background job on the board's rows, as of the same minute tick the cards use,
  // and every shift worker at work. Read on every view, for the tab's count: those and the standing agents running live.
  const running = useMemo(() => [...runningNow(boardRows, now), ...shiftWorkers(boardRows, shifts ?? [])], [boardRows, now, shifts])
  const agentsCount = running.length + liveRunningAgents(orbit.standing, running)
  // The card a viewed session sits on, for its tabs: refreshed as the board's rows change.
  const viewedId = view.kind === 'session' ? view.ref.id : null
  /** Opens a board row's thread (a card, its tab, or a row in its side-session list). */
  const viewRow = (row: Pick<OutsideRow, 'kind' | 'id'>) => void orbit.viewSession({ type: row.kind, id: row.id })
  // A session just started from a card's thread view, until the board lists it: the card's tabs show it as pending.
  const [joining, setJoining] = useState<{ id: string; top: string; title: string } | null>(null)
  const { family, pending } = useMemo(() => {
    const own = viewedId ? familyOf(families, viewedId) : null
    if (own || !joining || joining.id !== viewedId) return { family: own, pending: null }
    return { family: familyOf(families, joining.top), pending: { id: joining.id, title: joining.title } }
  }, [families, viewedId, joining])
  // The open session's title for the top strip, as its tab names it: from every tracked session (one gone quiet off the
  // board too), or the prompt of one just started that is not listed yet.
  const viewedRow = useMemo(() => (viewedId ? boardRows.find((r) => r.id === viewedId) : undefined), [boardRows, viewedId])
  const sessionTitle = viewedRow ? rowTitle(viewedRow) : joining && joining.id === viewedId ? joining.title : undefined
  // What the open session's side sessions cost, which its composer adds to its own as its card does.
  const sideCosts = useMemo(() => (family && viewedId ? sideSessionsUnder(family, viewedId).map((r) => r.cost) : undefined), [family, viewedId])
  // The open session as its card holds it; none while it is pending (just started, not listed yet).
  const viewedMember = family && viewedId ? familyMembers(family).find((m) => m.row.id === viewedId) : undefined
  // Only a card with side sessions (or one about to join) shows tabs.
  const tabbed = family !== null && (family.children.length > 0 || pending !== null)
  // The card the open session sits on, as the board pins it: its group's when the session is grouped, named by the group.
  const pinKey = family && boardCardKey(orbit.boardLayout, family.row.cardKey)
  const pinGroup = orbit.boardLayout.groups.find((g) => groupCardKey(g.id) === pinKey)

  // Pinned cards as tabs, from the same cards the board shows; the one standing for what shows is the selected tab.
  const pins = useMemo(() => pinnedTabs(families, orbit.boardLayout), [families, orbit.boardLayout])
  const shownKey = viewKey(view)
  const pinnedSelected = pins.find((p) => p.selects.includes(shownKey))?.card.key ?? null
  // Settings covers the content area while the view under it stays mounted, hidden: an unsent draft, its attachments
  // and a live voice conversation are all still there on Back. Any change of view (a search hit, a link) leaves Settings
  // for it, and so does picking a tab, a pin or a hit for the view already under it.
  const settingsOpen = settingsSection !== null
  const openReleaseNotes = useCallback(() => setSettingsSection('releases'), [])
  // A session opened from elsewhere (the bell) shows: Settings goes even when it was over that same session.
  const dismissSettings = useCallback(() => setSettingsSection(null), [])
  // The board or Sites is on screen (ready, that view, Settings closed). The host filter shows left of search only then,
  // filtering either, and holds its place otherwise.
  const hostFilterShown = orbit.ready && (view.kind === 'board' || view.kind === 'sites') && !settingsOpen
  useEffect(() => setSettingsSection(null), [shownKey])
  // Settings or setup over the content area: the view under it stays laid out, only unseen.
  const covered = settingsOpen || asking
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
  const readSendFolder = useCallback(() => bridge.settings.get(FOLDER_KEY), [bridge.settings])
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
  // A shift on the Shifts tab, from a card's shift line, a thread's strip or a worker's row in Running now.
  const viewShift = (shiftId: string) => {
    setSettingsSection(null)
    void orbit.select(shiftView(shiftId))
  }
  // The shift whose brief opened the session on screen (its worker's, or the thread it came from). Its thread's Back
  // returns to that brief while the view stays on that session's card, its family tabs included; any other view drops it.
  const [openedFrom, setOpenedFrom] = useState<{ shiftId: string; sessionId: string } | null>(null)
  const backToShift =
    openedFrom && view.kind === 'session' && (view.ref.id === openedFrom.sessionId || (family !== null && familyMembers(family).some((m) => m.row.id === openedFrom.sessionId)))
      ? openedFrom.shiftId
      : null
  useEffect(() => {
    if (openedFrom && !backToShift) setOpenedFrom(null)
  }, [openedFrom, backToShift])
  // A session a shift's brief names, by its run when Orbit has one, else by its card key (`provider:nativeRef`) on the
  // board.
  const openShiftSession = (shiftId: string, runId: string | null, key: string | null) => {
    const row = !runId && key ? boardRows.find((r) => r.cardKey === key) : undefined
    const ref: SessionRef | null = runId ? { type: 'run', id: runId } : row ? { type: row.kind, id: row.id } : null
    if (!ref) return
    setOpenedFrom({ shiftId, sessionId: ref.id })
    void orbit.viewSession(ref)
  }
  // The open session's shift: its row's link, the item it points at, and whether a shift can start from it.
  const viewedShift = viewedRow?.shift ? findItem(shifts, viewedRow.shift.itemId) : null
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
  const shellError = orbit.error ?? railError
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
              forYouCount={forYouCount}
              agentsCount={agentsCount}
              shifts={canStartShifts || (shifts?.length ?? 0) > 0}
              layout={layout}
              labels={layout === 'top' ? orbit.topLabels : orbit.railLabels}
              railWidth={orbit.railWidth}
              onRailWidth={orbit.setRailWidth}
              onRailLabels={orbit.setRailLabels}
              onSelect={(next) => {
                setSettingsSection(null)
                void orbit.select(next)
              }}
              controls={controls}
              notice={<UpdateBadge bridge={bridge} onInstall={orbit.installUpdate} />}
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
                    onSetDone={orbit.setRowDone}
                  />
                ) : undefined
              }
            />
          </div>
          <WorktreeConfirm kept={orbit.keptWorktree} onKeep={orbit.keepWorktree} onRemove={orbit.removeWorktree} />
          <div className={styles.pane}>
            <div className={styles.strip} {...inertWhen(asking)}>
              <PinnedRow
                pins={pins}
                labels={orbit.topLabels}
                selected={settingsOpen ? null : pinnedSelected}
                onOpen={openPinned}
                onMove={(key, beforeKey) => void orbit.movePin(key, beforeKey)}
                onUnpin={(key) => void orbit.unpin(key)}
                end={
                  <>
                    <HostFilter host={host} onChange={setHost} shown={hostFilterShown} />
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
                  </>
                }
                card={
                  view.kind === 'session' && tabbed && !settingsOpen
                    ? {
                        family,
                        activeId: view.ref.id,
                        onSelect: viewRow,
                        pending,
                      }
                    : undefined
                }
              />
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
                    <Agents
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
                  ) : view.kind === 'sites' ? (
                    <Sites
                      sites={orbit.sites}
                      errors={orbit.sitesErrors}
                      host={host}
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
                      shifts={shifts}
                      selectedId={view.shiftId}
                      canStart={canStartShifts}
                      now={now}
                      onSelect={(shiftId) => void orbit.select(shiftId ? shiftView(shiftId) : SHIFTS)}
                      onOpenSession={(shift: ShiftView, item: ShiftItemView) => openShiftSession(shift.id, item.runId, item.sessionKey)}
                      onOpenSource={(shift: ShiftView) => openShiftSession(shift.id, shift.sourceRunId, shift.sourceKey)}
                    />
                  ) : view.kind === 'session' ? (
                    <div className={styles.threadView}>
                      <div
                        className={styles.threadBody}
                        {...(tabbed ? familyPanelProps(view.ref.id) : {})}
                      >
                        {/* Voice talks to the session on screen and outlives its thread view, which remounts when a reply moves it. */}
                        <VoiceProvider
                          bridge={bridge}
                          session={view.ref}
                          startedBy={orbit.intent?.voice ?? null}
                          onStartedBy={orbit.consumeIntent}
                        >
                          <ThreadView
                            key={viewKey(view)}
                            bridge={bridge}
                            sessionRef={view.ref}
                            opened={orbit.opened}
                            drafts={threadDrafts}
                            sideCosts={sideCosts}
                            shift={{
                              link: viewedRow?.shift ?? null,
                              item: viewedShift?.item ?? null,
                              canStart: canStartShifts,
                              onView: viewShift,
                            }}
                            wideDefault={orbit.threadWidth === 'wide'}
                            onBack={() => void orbit.select(backToShift ? shiftView(backToShift) : BOARD)}
                            {...(backToShift ? { backTo: 'Shift' } : {})}
                            onShow={(ref) => void orbit.select(sessionView(ref))}
                            // New Child Session starts under the card's top session, so it joins this card's tabs. A card
                            // whose top keeps one conversation of its own (the dot) takes none: no button, no `/clear`.
                            parent={family && !PROVIDER_TRAITS[family.row.provider].oneConversation ? { type: family.row.kind, id: family.row.id } : null}
                            onStarted={(ref, title, voice) => {
                              if (family) setJoining({ id: ref.id, top: family.row.id, title })
                              void orbit.select(sessionView(ref), voice ? { voice } : null)
                            }}
                            // The check marks the session on screen, never another on its card. Marking the card's top
                            // session done goes back to the board once saved; a side session's stays on its thread, as
                            // reopening does.
                            card={
                              family && pinKey
                                ? {
                                    done: viewedMember?.placement.done ?? false,
                                    // The dot is never done (sessionPlacement), and a session just started is not listed
                                    // yet: neither shows a check. The dot's pin stays, as the pin is also its tab.
                                    onSetDone:
                                      viewedMember && !PROVIDER_TRAITS[viewedMember.row.provider].oneConversation
                                        ? (done) => orbit.setRowDone(viewedMember.row, done, done && viewedId === family.row.id ? () => void orbit.select(BOARD) : undefined)
                                        : undefined,
                                    pinTitle: pinGroup?.label,
                                    // Pinned as the board keeps it: by its card's key, or by its own from before it was
                                    // grouped. Unpinning clears both, so the thread can always undo what it shows.
                                    pinned: keptOnBoard(orbit.boardLayout)(family.row),
                                    onPin: async (pinned) => {
                                      await orbit.board.pin(pinKey, pinned)
                                      if (!pinned && family.row.cardKey !== pinKey && orbit.boardLayout.pinned.includes(family.row.cardKey)) {
                                        await orbit.board.pin(family.row.cardKey, false)
                                      }
                                    },
                                  }
                                : null
                            }
                          />
                        </VoiceProvider>
                      </div>
                    </div>
                  ) : (
                    <StartDock key="board" mode={startMode} draft={homeDraft} voice={bridge}>
                      <Board
                        families={families}
                        now={now}
                        onOpenOutside={orbit.openOutside}
                        onSetRowDone={orbit.setRowDone}
                        onRenameRow={orbit.renameRow}
                        onViewSession={viewRow}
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
              {viewReady && <UsageCorner hidden={covered} footer={!HAS_COMPOSER[view.kind]} />}
              {settingsSection !== null && (
                // Under setup too, Settings stays mounted but unseen and out of reach, like the view under it.
                <div className={styles.settingsLayer} {...coverProps(asking)}>
                  {errorLine}
                  <SettingsPage
                    layout={layout}
                    layoutError={orbit.layoutError}
                    onLayout={orbit.setLayout}
                    topLabels={orbit.topLabels}
                    topLabelsError={orbit.topLabelsError}
                    onTopLabels={orbit.setTopLabels}
                    railLabels={orbit.railLabels}
                    onRailLabels={orbit.setRailLabels}
                    threadWidth={orbit.threadWidth}
                    threadWidthError={orbit.threadWidthError}
                    onThreadWidth={orbit.setThreadWidth}
                    settings={bridge.settings}
                    approvalHook={bridge.approvalHook}
                    chrome={bridge.chrome}
                    remoteControl={bridge}
                    voice={bridge.voice}
                    storage={bridge.storage}
                    updates={bridge}
                    releaseNotes={bridge.releaseNotes}
                    onInstallUpdate={orbit.installUpdate}
                    section={settingsSection}
                    onSection={setSettingsSection}
                    onBack={closeSettings}
                  />
                </div>
              )}
              {/* Setup covers the view (and Settings) the way Settings covers the view. */}
              {setupShown && (
                <div className={styles.settingsLayer}>
                  {errorLine}
                  <SetupPage state={setupShown} settings={bridge.settings} />
                </div>
              )}
            </main>
          </div>
        </div>
        </ImageViewer>
      </SetupCovers.Provider>
    </SessionNames.Provider>
    </OpenLink.Provider>
    </OpenExternal.Provider>
  )
}
