import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  BoardLayout, NewTodo, OrbitBridge, OutsideRow, SendRequest, TaskGroup, TaskPassRate, Todo, TodoKind, TodoPatch, TodoSuggestion, KeptWorktree, RowRef,
} from '../../shared/types'
import { EMPTY_LAYOUT, pinnedOnBoard, oneRowPerCard } from '../../shared/board'
import type { Attachment } from '../../shared/attachments'
import type { StandingList } from '../../shared/standing'
import type { SiteList } from '../../shared/sites'
import type { SiteLayout } from '../../shared/siteGroups'
import { sessionPlacement } from '../../shared/outside'
import { errorMessage } from '../../shared/errors'
import { opensStarted } from '../composer/send'
import type { NewSession, SessionRef } from '../../shared/thread'
import { sessionFromKey } from '../../shared/thread'
import { RELEASE_NOTES_PLACE } from '../../shared/navigate'
import { BOARD, sessionView, viewFromKey, viewKey } from '../views'
import type { Layout, NavLabels, ThreadWidth, View, ViewIntent, VoiceStart } from '../views'
import { useSettingsChoice } from './useSettingsChoice'
import { clampRailWidth, RAIL_DEFAULT } from '../tabs/railSize'

export const LAYOUT_KEY = 'ui.layout'
/** The stored layout; anything but 'left' is the top strip. */
const readLayout = async (settings: OrbitBridge['settings']): Promise<Layout> => ((await settings.get(LAYOUT_KEY)) === 'left' ? 'left' : 'top')
export const TOP_LABELS_KEY = 'ui.topLabels'
export const RAIL_LABELS_KEY = 'ui.railLabels'
export const RAIL_WIDTH_KEY = 'ui.railWidth'
/** The one labels choice both navs shared before each had its own: it stands for either until that one is picked. */
const SHARED_LABELS_KEY = 'ui.navLabels'
/** A stored labels choice; anything but 'icons' is text. */
const labelsReader = (key: string) => async (settings: OrbitBridge['settings']): Promise<NavLabels> =>
  ((await settings.get(key)) ?? (await settings.get(SHARED_LABELS_KEY))) === 'icons' ? 'icons' : 'text'
const readTopLabels = labelsReader(TOP_LABELS_KEY)
const readRailLabels = labelsReader(RAIL_LABELS_KEY)
/** The stored rail width, kept within its range; none, or anything unreadable, is the default. */
const readRailWidth = async (settings: OrbitBridge['settings']): Promise<number> => {
  const stored = await settings.get(RAIL_WIDTH_KEY)
  return stored ? clampRailWidth(Number(stored)) : RAIL_DEFAULT
}
export const THREAD_WIDTH_KEY = 'ui.threadWidth'
/** The stored default thread width; anything but 'wide' is the reading measure. */
const readThreadWidth = async (settings: OrbitBridge['settings']): Promise<ThreadWidth> =>
  (await settings.get(THREAD_WIDTH_KEY)) === 'wide' ? 'wide' : 'standard'
export const SELECTED_KEY = 'ui.selected'
/** How long after the last session change (a 'sessions' or 'outside' broadcast) the Sites tab reads its list again. */
export const SITES_SESSION_READ_MS = 1_000

/** The value already held when the new one is the same, so an unchanged array or object keeps its identity. */
export function keep<T>(old: T | undefined, next: T): T {
  // Lists of different lengths differ: no need to serialize them.
  if (old === undefined || (Array.isArray(old) && Array.isArray(next) && old.length !== next.length)) return next
  return JSON.stringify(old) === JSON.stringify(next) ? old : next
}

/**
 * Whether another card still open on the board works in the same worktree as `row`: the board's own cards (one row per
 * card, a pinned card kept past its age) that are neither done nor aged off. `doneAt` holds when cards were marked done
 * here, for rows that do not show it yet: two cards marked done in quick succession would otherwise each still see the
 * other open, and neither would clean up.
 */
export function worktreeShared(row: OutsideRow, rows: OutsideRow[], layout: BoardLayout, doneAt: ReadonlyMap<string, string>, now: number): boolean {
  const pinned = pinnedOnBoard(layout)
  const path = row.worktree?.path
  // A card whose folder was not read to tell (worktreeUnchecked) works in this worktree when its folder is inside it.
  const inTree = (card: OutsideRow) =>
    card.worktree
      ? card.worktree.path === path
      : card.worktreeUnchecked === true && path !== undefined && card.folder !== null && (card.folder === path || card.folder.startsWith(`${path}/`))
  return oneRowPerCard(rows).some((card) => {
    if (card.cardKey === row.cardKey || !inTree(card)) return false
    const marked = doneAt.get(card.cardKey)
    const other = marked && !(card.markedDoneAt && Date.parse(card.markedDoneAt) >= Date.parse(marked)) ? { ...card, markedDoneAt: marked } : card
    const placement = sessionPlacement(other, now, pinned(other))
    return placement !== null && !placement.done
  })
}

/** A board row as the bridge names it. */
const rowRef = (row: OutsideRow): RowRef => ({ kind: row.kind, id: row.id })

/** Whether a worktree now holds more than the confirm showed: more files, commits or processes. */
const grew = (shown: KeptWorktree, now: KeptWorktree): boolean =>
  now.uncommitted > shown.uncommitted || now.unsaved > shown.unsaved || now.running > shown.running

/** What useOrbit tells its caller (the shell) when main asks it to show something (a link, the menu bar). */
export interface OrbitHooks {
  /** A session was asked for: it shows over anything covering the view, Settings included. */
  onSession?(): void
  /** Settings > Release notes were asked for. */
  onReleaseNotes?(): void
}

/**
 * The app's state, read through the bridge: the board's sessions, Tasks, layout and selection. Main's change broadcasts
 * reload the lists they touch.
 */

export function useOrbit(bridge: OrbitBridge, hooks: OrbitHooks = {}) {
  const [ready, setReady] = useState(false)
  /** Main's launch has finished (bridge.launched): from then on a session's thread can be read. */
  const [launched, setLaunched] = useState(false)
  const layout = useSettingsChoice<Layout>(bridge.settings, 'top', readLayout)
  const topLabels = useSettingsChoice<NavLabels>(bridge.settings, 'text', readTopLabels)
  const railLabels = useSettingsChoice<NavLabels>(bridge.settings, 'text', readRailLabels)
  const railWidth = useSettingsChoice<number>(bridge.settings, RAIL_DEFAULT, readRailWidth)
  const threadWidth = useSettingsChoice<ThreadWidth>(bridge.settings, 'standard', readThreadWidth)
  /** The stored view key ('board', 'for-you', a session's); see views.ts. */
  const [selectedSetting, setSelectedSetting] = useState<string | null>(null)
  /** A one-shot intent carried by the last navigation (with its view's key), until that view consumes it. */
  const [intent, setIntent] = useState<{ key: string; intent: ViewIntent } | null>(null)
  /** The view key Chad last navigated to himself (select); null for the view restored at launch. */
  const [openedKey, setOpenedKey] = useState<string | null>(null)
  // Kept apart: a successful refresh clears its own error, never an action's.
  const [actionError, setActionError] = useState<string | null>(null)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  // Why main's launch failed. Kept apart too: the board's lists still answer then, and their refresh must not clear it.
  const [launchError, setLaunchError] = useState<string | null>(null)
  const [outside, setOutside] = useState<OutsideRow[]>([])
  /** Runs Orbit drives as board rows (kind 'run'). */
  const [sessionRows, setSessionRows] = useState<OutsideRow[]>([])
  const [followUps, setFollowUps] = useState<{ todos: Todo[]; suggestions: TodoSuggestion[] }>({ todos: [], suggestions: [] })
  /** The live task groups and this week's screen pass rate. */
  const [tasks, setTasks] = useState<{ groups: TaskGroup[]; passRate: TaskPassRate }>({ groups: [], passRate: { ready: 0, screened: 0 } })
  const [forYouPaused, setForYouPaused] = useState<string | null>(null)
  /** Chad's groups and pins on the board. */
  const [boardLayout, setBoardLayout] = useState<BoardLayout>(EMPTY_LAYOUT)
  /**
   * Worktrees cards marked done left behind because removing them would lose work, with each card's row, oldest first.
   * The confirm asks about the first; a card marked done while it is open waits its turn.
   */
  const [keptWorktrees, setKeptWorktrees] = useState<{ row: OutsideRow; cleanup: KeptWorktree }[]>([])
  /** Standing agents and the sources that could not be read, for the Agents tab; null until first read there. */
  const [standing, setStanding] = useState<StandingList | null>(null)
  /**
   * Why the last standing read failed, and why the latest refresh failed: kept apart, so a read that succeeds after a
   * refresh failed (or the other way round) never erases the other's failure. Each clears only on its own success.
   */
  const [standingReadError, setStandingReadError] = useState<string | null>(null)
  const [standingRefreshError, setStandingRefreshError] = useState<string | null>(null)
  /** The latest refresh asked for: only its outcome sets standingRefreshError (a replaced one's answer is dropped). */
  const standingRefreshes = useRef(0)
  /** Published sites and the sources that could not be read, for the Sites tab; null until first read there. */
  const [sites, setSites] = useState<SiteList | null>(null)
  /** Chad's groups of sites; null until first read on the Sites tab, empty after a first read that failed. */
  const [siteLayout, setSiteLayout] = useState<SiteLayout | null>(null)
  /** Why the last read of the groups failed; apart from the list's, so neither clears the other. */
  const [siteLayoutError, setSiteLayoutError] = useState<string | null>(null)
  /** Why the last sites read failed, and why the latest refresh failed, kept apart as the standing ones are. */
  const [sitesReadError, setSitesReadError] = useState<string | null>(null)
  const [sitesRefreshError, setSitesRefreshError] = useState<string | null>(null)
  /** The latest sites refresh asked for: only its outcome sets sitesRefreshError and ends sitesFetching. */
  const sitesRefreshes = useRef(0)
  /** A sites refresh runs (arriving on the tab or its Refresh): the tab spins, and says it has nothing only after. */
  const [sitesFetching, setSitesFetching] = useState(false)

  // After a launch that failed only the board's lists can be read, so the board shows whatever was stored or picked.
  const view = useMemo<View>(() => (launchError !== null ? BOARD : viewFromKey(selectedSetting)), [launchError, selectedSetting])
  /** When each card was marked done here (by card key), until reopened: the rows may not show it yet. */
  const doneAt = useRef(new Map<string, string>())
  /** Worktrees a cleanup is running for, by path: a second done in the same worktree waits for none and starts none. */
  const cleaning = useRef(new Set<string>())
  useEffect(() => {
    let live = true
    // The stored view first: the shell shows once it is in, beside the lists below. A read that failed opens the board.
    void bridge.settings.get(SELECTED_KEY).then(
      (s) => {
        if (!live) return
        setSelectedSetting(viewKey(viewFromKey(s)))
        setReady(true)
      },
      (err: unknown) => {
        if (!live) return
        setRefreshError(errorMessage(err))
        setReady(true)
      },
    )
    // Outside sessions tracked on the board: loaded now and again whenever main lists, reads, files or updates one.
    const loadOutside = () =>
      bridge.outside.list().then(
        (rows) => live && setOutside((old) => keep(old, rows)),
        (err: unknown) => live && setRefreshError(errorMessage(err)),
      )
    void loadOutside()
    // Runs on the board: loaded now and again whenever one starts, changes state, is filed or marked done.
    const loadSessions = () =>
      bridge.sessions.list().then(
        (rows) => live && setSessionRows((old) => keep(old, rows)),
        (err: unknown) => live && setRefreshError(errorMessage(err)),
      )
    void loadSessions()
    // Follow-ups: loaded now and again whenever main (or Tasks) changes one.
    const loadTodos = () =>
      bridge.todos.list().then(
        (next) => live && setFollowUps((old) => ({ todos: keep(old.todos, next.todos), suggestions: keep(old.suggestions, next.suggestions) })),
        (err: unknown) => live && setRefreshError(errorMessage(err)),
      )
    void loadTodos()
    // Task groups and the pass rate: loaded now and again with the todos (every group change tells 'todos') and the
    // board (a dissolved Home group clears Open on Home).
    const loadTaskGroups = () =>
      bridge.tasks.groups().then(
        (next) => live && setTasks((old) => keep(old, next)),
        (err: unknown) => live && setRefreshError(errorMessage(err)),
      )
    void loadTaskGroups()
    // Whether the Tasks session is paused: loaded now and again whenever it pauses or resumes.
    const loadForYou = () =>
      bridge.foryou.status().then(
        (status) => live && setForYouPaused(status.paused),
        (err: unknown) => live && setRefreshError(errorMessage(err)),
      )
    void loadForYou()
    // Chad's groups and pins: loaded now and again whenever he groups, renames, ungroups or pins.
    const loadBoard = () =>
      bridge.board.layout().then(
        (next) => live && setBoardLayout((old) => keep(old, next)),
        (err: unknown) => live && setRefreshError(errorMessage(err)),
      )
    void loadBoard()
    // While main launches, the lists above hold what the last quit left; its change events at the end of the launch
    // read them again, like any change.
    void bridge.launched().then(
      () => live && setLaunched(true),
      (err: unknown) => live && setLaunchError(errorMessage(err)),
    )
    const off = bridge.onChange((e) => {
      if (e.kind === 'outside') void loadOutside()
      // Replying to an outside session files it as a run, so outside changes can move rows between the two.
      if (e.kind === 'sessions' || e.kind === 'outside') void loadSessions()
      // A todo's source title and whether it opens come from the outside sessions, so their changes reload todos too.
      if (e.kind === 'outside' || e.kind === 'todos') void loadTodos()
      // A group's counts change with its todos, and its Home group (Open on Home) with the board.
      if (e.kind === 'todos' || e.kind === 'board') void loadTaskGroups()
      if (e.kind === 'foryou') void loadForYou()
      if (e.kind === 'board') void loadBoard()
    })
    return () => {
      live = false
      off()
    }
  }, [bridge])

  // Standing agents are read on every view, so the Agents tab's count holds what runs: what main holds when the window
  // opens (held(), which reads no store: asking for the list sooner than the first session scan would make main read
  // Claude's sessions before the scan does), then on every 'standing' broadcast, the first of which follows that scan
  // (main's first read of a store tells the windows). A read answers from main's memory. Arriving at the tab
  // reads too (a read that failed is tried again) and asks main to fetch the cloud sources when its last fetch is stale
  // (Codex Cloud is fetched when the tab opens, not polled); a fetch that changes the list broadcasts, which rereads it.
  // What was read stays held, so the tab never paints empty.
  const readStanding = useCallback(
    (held = false) =>
      (held ? bridge.standing.held() : bridge.standing.list()).then(
        (next) => {
          setStanding((old) => keep(old ?? undefined, next))
          setStandingReadError(null)
        },
        (err: unknown) => setStandingReadError(errorMessage(err)),
      ),
    [bridge],
  )
  // A forced refresh while one runs replaces it (main stops the running fetch), so a hung fetch never holds the tab:
  // only the latest request's outcome counts, and one it replaced says nothing when it settles.
  const refreshStanding = useCallback(
    (force: boolean) => {
      const asked = ++standingRefreshes.current
      const latest = () => asked === standingRefreshes.current
      return bridge.standing.refresh(force).then(
        () => latest() && setStandingRefreshError(null),
        (err: unknown) => latest() && setStandingRefreshError(errorMessage(err)),
      )
    },
    [bridge],
  )
  useEffect(() => {
    const off = bridge.onChange((e) => {
      if (e.kind === 'standing') void readStanding()
    })
    // What main already holds: a window opened after main's first reads (a reload, reopened from the Dock) hears no
    // broadcast for them.
    void readStanding(true)
    return off
  }, [bridge, readStanding])
  const agentsShown = view.kind === 'agents'
  useEffect(() => {
    if (!agentsShown) return
    void readStanding()
    void refreshStanding(false)
  }, [agentsShown, readStanding, refreshStanding])
  const standingErrors = useMemo(
    () => [...new Set([standingRefreshError, standingReadError].filter((e): e is string => e !== null))],
    [standingRefreshError, standingReadError],
  )

  // Published sites are read only while the Sites tab shows (no count needs them elsewhere): once on arriving (with a
  // fetch of ChatGPT Sites when its last one is stale) and on every 'sites' broadcast; what was read stays held for the
  // next arrival.
  const readSites = useCallback(
    () =>
      bridge.sites.list().then(
        (next) => {
          setSites((old) => keep(old ?? undefined, next))
          setSitesReadError(null)
        },
        (err: unknown) => setSitesReadError(errorMessage(err)),
      ),
    [bridge],
  )
  // Chad's groups are the database's alone: read on arriving, on Refresh and on each 'siteGroups' broadcast. A failed
  // read keeps the groups last read (none, before one worked), and the page says why.
  const readSiteLayout = useCallback(
    () =>
      bridge.sites.layout().then(
        (layout) => {
          setSiteLayout((old) => keep(old ?? undefined, layout))
          setSiteLayoutError(null)
        },
        (err: unknown) => setSiteLayoutError(errorMessage(err)),
      ),
    [bridge],
  )
  // As with standing: a forced refresh replaces one still running, and only the latest request's outcome counts.
  const refreshSites = useCallback(
    (force: boolean) => {
      const asked = ++sitesRefreshes.current
      const latest = () => asked === sitesRefreshes.current
      setSitesFetching(true)
      // Refresh reads the groups again too, at once (they are the database's, never waiting on a provider's CLI), so
      // groups that once failed to read come back with it.
      const groupsRead = force ? readSiteLayout() : undefined
      // Busy until the list it may have changed is read here too: a change's broadcast and its read may land after the
      // refresh answers, and the tab must not say it has nothing in between.
      const listRead = bridge.sites
        .refresh(force)
        .then(
          () => latest() && setSitesRefreshError(null),
          (err: unknown) => latest() && setSitesRefreshError(errorMessage(err)),
        )
        // Only while the tab still shows: the next arrival reads anyway.
        .then(() => (sitesShownRef.current ? readSites() : undefined))
      return Promise.all([groupsRead, listRead]).finally(() => latest() && setSitesFetching(false))
    },
    [bridge, readSites, readSiteLayout],
  )
  const sitesShown = view.kind === 'sites'
  const sitesShownRef = useRef(sitesShown)
  sitesShownRef.current = sitesShown
  useEffect(() => {
    if (!sitesShown) return
    // Listening first, so the refresh's own broadcast is heard. A session filed, renamed or moved ('sessions', 'outside')
    // changes the session a row links to, which main names at each read; a running session broadcasts many times a
    // second, so those read at most once per SITES_SESSION_READ_MS, never put off for longer by later broadcasts.
    let pending: ReturnType<typeof setTimeout> | undefined
    const off = bridge.onChange((e) => {
      if (e.kind === 'sites') void readSites()
      else if (e.kind === 'siteGroups') void readSiteLayout()
      else if ((e.kind === 'sessions' || e.kind === 'outside') && pending === undefined) {
        pending = setTimeout(() => {
          pending = undefined
          void readSites()
        }, SITES_SESSION_READ_MS)
      }
    })
    void readSites()
    void readSiteLayout()
    void refreshSites(false)
    return () => {
      clearTimeout(pending)
      off()
    }
  }, [bridge, sitesShown, readSites, readSiteLayout, refreshSites])
  const sitesErrors = useMemo(
    () => [...new Set([sitesRefreshError, sitesReadError, siteLayoutError].filter((e): e is string => e !== null))],
    [sitesRefreshError, sitesReadError, siteLayoutError],
  )

  /**
   * Shows a view: the board, Tasks, Agents, Sites or a session's thread. Persists the choice. An intent
   * rides along once (a voice-started session's words); a navigation without one clears any not yet consumed. The view changes
   * here at once and the writes follow: before main's launch has finished they wait for it, and a click on the early
   * board must not look dead meanwhile.
   */
  const select = useCallback(
    async (next: View, withIntent: ViewIntent | null = null) => {
      const key = viewKey(next)
      setSelectedSetting(key)
      setOpenedKey(key)
      setIntent(withIntent ? { key, intent: withIntent } : null)
      await bridge.settings.set(SELECTED_KEY, key)
    },
    [bridge],
  )


  /**
   * Runs an action; its error stays on screen until the next action starts. Main broadcasts every change an
   * action makes, and that broadcast refreshes the view, so an action does not refresh on its own.
   */
  const act = useCallback(async (fn: () => Promise<unknown>) => {
    setActionError(null)
    try {
      await fn()
    } catch (err) {
      setActionError(errorMessage(err))
    }
  }, [])
  // Stable, so the bell's memo holds (it takes this as a prop).
  const installUpdate = useCallback(() => act(() => bridge.updates.install()), [act, bridge])

  // An orbit:// link shows its session's thread. Main holds the newest link until it is taken: taken once the first load
  // is in, so the stored selection that load applies cannot replace the link's, and again each time a link arrives.
  // selectLatest keeps that to one take per load rather than one per selection change.
  const selectLatest = useRef(select)
  selectLatest.current = select
  const hooksLatest = useRef(hooks)
  hooksLatest.current = hooks
  useEffect(() => {
    if (!ready) return
    const take = (): void =>
      void act(async () => {
        const key = await bridge.pendingNavigate()
        if (key === null) return
        if (key === RELEASE_NOTES_PLACE) {
          hooksLatest.current.onReleaseNotes?.()
          return
        }
        const ref = sessionFromKey(key)
        if (ref) {
          hooksLatest.current.onSession?.()
          await selectLatest.current(sessionView(ref))
        } else console.warn(`[orbit] ignored a link to ${key}: not a session key`)
      })
    const off = bridge.onNavigate(take)
    take()
    return off
  }, [ready, bridge, act])

  const consumeIntent = useCallback(() => setIntent(null), [])

  /** Whether another card open on the board, as it stands now, works in `row`'s worktree. */
  const shared = (row: OutsideRow) => worktreeShared(row, [...outside, ...sessionRows], boardLayout, doneAt.current, Date.now())

  return {
    // Ready once the stored layout, labels, rail width and thread width are applied too, so the shell never shows its
    // defaults first.
    ready: ready && layout.ready && topLabels.ready && railLabels.ready && railWidth.ready && threadWidth.ready,
    /** Main's launch has finished; until then a session's thread is not read. */
    launched,
    /** The view on screen still waits on main's launch, behind the checking line: a session until the launch has finished. */
    awaitsLaunch: view.kind === 'session' && !launched,
    error: actionError ?? launchError ?? refreshError,
    outside,
    sessionRows,
    todos: followUps.todos,
    suggestions: followUps.suggestions,
    /** The live task groups, oldest first. */
    taskGroups: tasks.groups,
    /** Of the Auto tasks first screened this week, how many were ready (hidden by the page when none were screened). */
    passRate: tasks.passRate,
    /** Top strip or left rail; a pick shows at once, and a failed save puts the stored choice back with `layoutError`. */
    layout: layout.value,
    layoutError: layout.error,
    /**
     * The top tabs' labels (the strip's and the pinned row's) and the left rail's: names, or only icons (the rail
     * folded). A pick shows at once, and a failed save puts the stored choice back with its error.
     */
    topLabels: topLabels.value,
    topLabelsError: topLabels.error,
    railLabels: railLabels.value,
    railLabelsError: railLabels.error,
    /** The left rail's width with its names showing; a failed save puts the stored width back with its error. */
    railWidth: railWidth.value,
    railWidthError: railWidth.error,
    /** How wide a session's thread opens, until its own toggle says otherwise; a failed save puts the stored one back. */
    threadWidth: threadWidth.value,
    threadWidthError: threadWidth.error,
    /** What the content area shows. */
    view,
    /** The one-shot intent of the last navigation, while its view shows and until consumeIntent clears it. */
    intent: intent && intent.key === viewKey(view) ? intent.intent : null,
    consumeIntent,
    /** Whether Chad navigated to the view on screen himself (a click, a link), not the view restored at launch. */
    opened: openedKey !== null && openedKey === viewKey(view),
    select,
    setLayout: (next: Layout) => layout.write(next, [[LAYOUT_KEY, next]]),
    setTopLabels: (next: NavLabels) => topLabels.write(next, [[TOP_LABELS_KEY, next]]),
    setRailLabels: (next: NavLabels) => railLabels.write(next, [[RAIL_LABELS_KEY, next]]),
    setRailWidth: (next: number) => railWidth.write(next, [[RAIL_WIDTH_KEY, String(next)]]),
    setThreadWidth: (next: ThreadWidth) => threadWidth.write(next, [[THREAD_WIDTH_KEY, next]]),
    /** Opening resolves or rejects to the card, which shows its own error. */
    openOutside: (id: string) => bridge.outside.open(id),
    /** Opens a board session's thread. */
    viewSession: (ref: SessionRef) => act(() => select(sessionView(ref))),
    /** Restarts into the downloaded update; a failure shows on the error line like any action's. */
    installUpdate,
    /**
     * Starts a session from the board's composer; opens its thread unless Settings says to run it in the background.
     * Started by voice, its thread always opens and its voice carries on there. Rejects to the composer.
     */
    startSession: async (input: NewSession, voice?: VoiceStart) => {
      const open = await opensStarted(bridge.settings, voice)
      const run = await bridge.sessions.start(input)
      if (open) await select(sessionView({ type: 'run', id: run.id }), voice ? { voice } : null)
    },
    /**
     * Marks a board session done, or not done; resolves or rejects to its card. Done also cleans up the worktree the
     * session ran in, once no other card still open on the board works in it (the last one marked done cleans up):
     * removed when nothing would be lost, else kept for the confirm. By the time cleanup settles the done card has
     * moved to Previous work (Recent while pinned) as a new card, so a cleanup failure shows as the app's error. `recorded` runs once the
     * mark itself is saved, before any cleanup (the thread view leaves for the board then, not seconds later). A row whose
     * folder the lists could not read (worktreeUnchecked), or a Claude session (its transcript names where it works now,
     * which the lists may not know yet), has its worktree read by main first (board.worktreeOf).
     */
    setRowDone: async (row: OutsideRow, done: boolean, recorded?: () => void) => {
      await (row.kind === 'run' ? bridge.sessions.setDone(row.id, done) : bridge.outside.setDone(row.id, done))
      recorded?.()
      if (!done) {
        // Reopened: it holds its worktree again, and a confirm still waiting on it no longer applies.
        doneAt.current.delete(row.cardKey)
        setKeptWorktrees((q) => q.filter((k) => k.row.id !== row.id))
        return
      }
      doneAt.current.set(row.cardKey, new Date().toISOString())
      // A folder the lists could not read (worktreeUnchecked) is read now, with Chad's own access, before anything else;
      // so is where a Claude session works now, from its transcript, whatever worktree the lists last knew for it.
      let tree = row.worktree
      if (row.provider === 'claude' || (!tree && row.worktreeUnchecked)) {
        try {
          tree = (await bridge.board.worktreeOf(rowRef(row))) ?? undefined
        } catch (err) {
          setActionError(errorMessage(err))
          return
        }
      }
      const path = tree?.path
      if (!path || cleaning.current.has(path) || shared({ ...row, worktree: tree })) return
      cleaning.current.add(path)
      try {
        const cleanup = await bridge.board.cleanUpWorktree(rowRef(row), false)
        // Reopened while the cleanup ran (possible once the thread view has left for the board): nothing to confirm.
        if (cleanup.status === 'kept' && doneAt.current.has(row.cardKey)) setKeptWorktrees((q) => [...q.filter((k) => k.row.id !== row.id), { row, cleanup }])
      } catch (err) {
        setActionError(errorMessage(err))
      } finally {
        cleaning.current.delete(path)
      }
    },
    /** What the first kept worktree still holds, while the confirm asks about it; null when none waits. */
    keptWorktree: keptWorktrees[0]?.cleanup ?? null,
    /** Keeps the asked-about worktree as it is and moves the confirm on to the next, if any. */
    keepWorktree: () => setKeptWorktrees((q) => q.slice(1)),
    /**
     * Removes the asked-about worktree and moves the confirm on; rejects to the confirm, which stays open. It checks
     * again first: a card opened in the worktree since refuses it, and a worktree that now holds more than the confirm
     * showed, or another worktree than the one it asked about, asks again about what it holds now.
     */
    removeWorktree: async () => {
      const head = keptWorktrees[0]
      if (!head) return
      if (shared(head.row)) throw new Error('A card open on the board works in this worktree now, so it stays.')
      const now = await bridge.board.cleanUpWorktree(rowRef(head.row), false)
      if (now.status === 'kept') {
        // Another worktree than the one asked about (its session moved since) or one holding more than it showed.
        if (now.name !== head.cleanup.name || grew(head.cleanup, now)) {
          setKeptWorktrees((q) => [{ row: head.row, cleanup: now }, ...q.slice(1)])
          throw new Error('The worktree changed since this asked. Check what it holds now before removing it.')
        }
        await bridge.board.cleanUpWorktree(rowRef(head.row), true)
      }
      setKeptWorktrees((q) => q.slice(1))
    },
    /** Renames a board session; resolves or rejects to its card. */
    renameRow: (row: OutsideRow, title: string) => bridge.sessions.rename({ type: row.kind, id: row.id }, title),
    /** Chad's groups and pins on the board. */
    boardLayout,
    /** Board arrangement actions resolve or reject to the card (or the board, for a drop), which shows its own error; main's broadcast reloads the layout. */
    board: bridge.board,
    /** Moves a pinned tab before another (or to the end); from the tabs, so a failure shows as the app's error. */
    movePin: (cardKey: string, beforeKey: string | null) => act(() => bridge.board.movePin(cardKey, beforeKey)),
    /** Unpins a card from its pinned tab; a failure shows as the app's error. */
    unpin: (cardKey: string) => act(() => bridge.board.pin(cardKey, false)),
    /** Follow-up actions resolve or reject to the tab, which shows its own error beside the row; main's broadcast refreshes the list. */
    createTodo: (input: NewTodo) => bridge.todos.create(input),
    updateTodo: (id: string, patch: TodoPatch) => bridge.todos.update(id, patch),
    closeTodo: (id: string, kind?: 'closed' | 'dismissed') => bridge.todos.close(id, kind),
    reopenTodo: (id: string) => bridge.todos.reopen(id),
    undoTodo: (eventId: string) => bridge.todos.undo(eventId),
    removeTodo: (id: string) => bridge.todos.remove(id),
    openTodoSource: (id: string) => bridge.todos.openSource(id),
    acceptSuggestion: (id: string) => bridge.todos.acceptSuggestion(id),
    dismissSuggestion: (id: string) => bridge.todos.dismissSuggestion(id),
    /** Task group actions resolve or reject to the tab, which shows its own error; main's 'todos' broadcast reloads the groups. */
    createTaskGroup: (name: string, todoIds?: string[]) => bridge.tasks.createGroup(name, todoIds),
    renameTaskGroup: (id: string, name: string) => bridge.tasks.renameGroup(id, name),
    setTaskGroupFolder: (id: string, folder: string | null) => bridge.tasks.setGroupFolder(id, folder),
    setTaskGroupExtraFolders: (id: string, folders: string[]) => bridge.tasks.setGroupExtraFolders(id, folders),
    /** The task groups read again now (the send dialog's Retry); a failed read rejects with why. */
    reloadTaskGroups: () => bridge.tasks.groups().then((next) => setTasks((old) => keep(old, next))),
    taskExtraFolderDefaults: () => bridge.foryou.extraFolders(),
    setTaskExtraFolderDefaults: (folders: string[]) => bridge.foryou.setExtraFolders(folders),
    dissolveTaskGroup: (id: string) => bridge.tasks.dissolveGroup(id),
    moveTodo: (todoId: string, groupId: string | null) => bridge.tasks.move(todoId, groupId),
    groupSimilar: (kind: TodoKind) => bridge.tasks.groupSimilar(kind),
    undoTaskBatch: (batchId: string) => bridge.tasks.undoBatch(batchId),
    screenTaskGroup: (groupId: string) => bridge.tasks.screen(groupId),
    previewTaskSend: (groupId: string) => bridge.tasks.sendPreview(groupId),
    sendTaskGroup: (req: SendRequest) => bridge.tasks.send(req),
    /** Why the Tasks session is paused, or null while it runs. */
    forYouPaused,
    /** Standing agents for the Agents tab, read while it shows; null until the first read there. */
    standing,
    /** Why the last standing read and the latest refresh failed, each until its own next success. */
    standingErrors,
    /**
     * Fetches the cloud sources again, whatever their age, replacing a refresh still running, then reads the list again:
     * main broadcasts only a change, so a read that failed would otherwise stay on screen. Never rejects: a failure
     * shows in standingErrors.
     */
    refreshStanding: () => refreshStanding(true).then(() => readStanding()),
    /** Opens a standing agent (or one of its runs) in its app or on the web; rejects to the row, which shows why. */
    openStanding: (key: string, runId?: string) => bridge.standing.open(key, runId),
    /** Published sites for the Sites tab, read while it shows; null until the first read there. */
    sites,
    /** Why the last sites read, groups read and latest refresh failed, each until its own next success. */
    sitesErrors,
    /** A sites refresh runs (arriving on the tab, or Refresh): only the latest one's end clears it. */
    sitesFetching,
    /**
     * Fetches the network sources again, whatever their age, replacing a refresh still running, then reads the list
     * again (main broadcasts only a change); reads the groups again at once. Never rejects: a failure shows in sitesErrors.
     */
    refreshSites: () => refreshSites(true),
    /** Opens a site's address in the browser; rejects to the row, which shows why. */
    openSite: (key: string) => bridge.sites.open(key),
    changeSiteTitle: (collectionKey: string, id: string, title: string) => bridge.sites.changeTitle(collectionKey, id, title),
    changeSiteAddress: (collectionKey: string, id: string, name: string, confirmed: boolean) => bridge.sites.changeAddress(collectionKey, id, name, confirmed),
    /** Chad's groups of sites, read on the Sites tab; null until a read works. */
    siteLayout,
    /** The groups' read failed and none worked before: the sites list without groups, and grouping waits for a read. */
    siteGroupsUnreadable: siteLayout === null && siteLayoutError !== null,
    /** Making, joining, leaving, renaming and dissolving site groups; each rejects to the page, and its broadcast rereads. */
    siteGroups: bridge.sites,
    /** Tell Tasks and Retry resolve or reject to the tab; main's broadcasts refresh the list and the pause. */
    tellForYou: (text: string, images: Attachment[]) => bridge.foryou.tell(text, images),
    resumeForYou: () => bridge.foryou.resume(),
    openExternal: (url: string) => act(() => bridge.openExternal(url)),
    openLink: (href: string, folder: string | null) => act(() => bridge.openLink(href, folder)),
  }
}
