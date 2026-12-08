import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  ArtifactVersion, BoardLayout, CompareRequest, CompareTarget, Comparison, Decision, Goal, GoalPatch, NewGoal, NewTodo, OrbitBridge,
  OutsideRow, PendingRequest, RequestAnswer, Run, RunEvent, SearchHit, SendRequest, TaskGroup, TaskPassRate, Todo, TodoPatch, TodoSuggestion, KeptWorktree, RowRef,
} from '../../shared/types'
import { EMPTY_LAYOUT, keptOnBoard, oneRowPerCard } from '../../shared/board'
import type { GoalRunJobs, StandingList } from '../../shared/standing'
import type { SiteList } from '../../shared/sites'
import { sessionPlacement } from '../../shared/outside'
import type { Attachment } from '../../shared/attachments'
import { errorMessage } from '../../shared/errors'
import { opensStarted, sendMessage } from '../composer/send'
import type { SendAction } from '../composer/send'
import type { NewSession, SessionRef } from '../../shared/thread'
import { sessionFromKey } from '../../shared/thread'
import { BOARD, goalView, sessionView, viewFromKey, viewKey } from '../views'
import type { Layout, NavLabels, View, ViewIntent, VoiceStart } from '../views'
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
export const SELECTED_KEY = 'ui.selected'
/** Ages and placements move with time (a silent Codex turn leaves Working), so the view refreshes even when nothing broadcasts. */
const REFRESH_EVERY_MS = 60_000
/** How long after the last session change (a 'goals' or 'outside' broadcast) the Sites tab reads its list again. */
export const SITES_SESSION_READ_MS = 1_000

export interface GoalDetail {
  goalId: string
  runs: Run[]
  events: RunEvent[]
  pending: PendingRequest[]
  decisions: Decision[]
  files: ArtifactVersion[]
  /** The goal's second opinions, reviews and adopted findings, oldest first. */
  comparisons: Comparison[]
  /** The highest event cursor held; the next load asks only for events after it. */
  lastCursor: number
}

/** A search hit inside a goal that the goal view scrolls to and highlights once its rows load. */
export interface SearchFocus {
  goalId: string
  kind: 'decision' | 'file' | 'run'
  refId: string
}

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
  const kept = keptOnBoard(layout)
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
    const placement = sessionPlacement(other, now, kept(other))
    return placement !== null && !placement.done
  })
}

/** A board row as the bridge names it. */
const rowRef = (row: OutsideRow): RowRef => ({ kind: row.kind, id: row.id })

/** Whether a worktree now holds more than the confirm showed: more files, commits or processes. */
const grew = (shown: KeptWorktree, now: KeptWorktree): boolean =>
  now.uncommitted > shown.uncommitted || now.unsaved > shown.unsaved || now.running > shown.running

/**
 * The app's state, read through the bridge: goals, layout, selection and the selected goal's runs, events and
 * requests. Main's change broadcasts trigger a refresh; overlapping refreshes collapse into one more pass.
 */
export function useOrbit(bridge: OrbitBridge) {
  const [ready, setReady] = useState(false)
  /** Main's launch has finished (bridge.launched): from then on a goal's runs and a session's thread can be read. */
  const [launched, setLaunched] = useState(false)
  /**
   * The selection on screen was made before main's launch had finished: restored when the page opened, or picked on
   * the early board. A goal picked then stays behind the checking line until its detail is in, so it never paints
   * empty; one picked later shows at once, as ever.
   */
  const [pickedEarly, setPickedEarly] = useState(true)
  /** The goal whose closed tab a pick is opening, until main's goals say it is open too, or the write fails. */
  const [opening, setOpening] = useState<string | null>(null)
  const [goals, setGoals] = useState<Goal[]>([])
  const layout = useSettingsChoice<Layout>(bridge.settings, 'top', readLayout)
  const topLabels = useSettingsChoice<NavLabels>(bridge.settings, 'text', readTopLabels)
  const railLabels = useSettingsChoice<NavLabels>(bridge.settings, 'text', readRailLabels)
  const railWidth = useSettingsChoice<number>(bridge.settings, RAIL_DEFAULT, readRailWidth)
  /** The stored view key ('board', 'for-you' or a goal id); see views.ts. */
  const [selectedSetting, setSelectedSetting] = useState<string | null>(null)
  /** A one-shot intent carried by the last navigation (with its view's key), until that view consumes it. */
  const [intent, setIntent] = useState<{ key: string; intent: ViewIntent } | null>(null)
  /** The view key Chad last navigated to himself (select); null for the view restored at launch. */
  const [openedKey, setOpenedKey] = useState<string | null>(null)
  const [detail, setDetail] = useState<GoalDetail | null>(null)
  // Kept apart: a successful refresh clears its own error, never an action's.
  const [actionError, setActionError] = useState<string | null>(null)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  // Why main's launch failed. Kept apart too: the board's lists still answer then, and their refresh must not clear it.
  const [launchError, setLaunchError] = useState<string | null>(null)
  const [focus, setFocus] = useState<SearchFocus | null>(null)
  const [outside, setOutside] = useState<OutsideRow[]>([])
  /** Goal-less runs as board rows (kind 'run'). */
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
  /** Asks for a coalesced goalJobs read while the Agents tab shows (Refresh uses it); does nothing elsewhere. */
  const readGoalJobs = useRef<() => void>(() => {})
  /** Sessions filed under goals with background jobs that may still run, for the Agents tab's Running now; read while it shows. */
  const [goalJobs, setGoalJobs] = useState<GoalRunJobs[]>([])
  /** Why the last read of goalJobs failed; clears on the next that succeeds. Shown with the standing errors. */
  const [goalJobsError, setGoalJobsError] = useState<string | null>(null)
  /** Published sites and the sources that could not be read, for the Sites tab; null until first read there. */
  const [sites, setSites] = useState<SiteList | null>(null)
  /** Why the last sites read failed, and why the latest refresh failed, kept apart as the standing ones are. */
  const [sitesReadError, setSitesReadError] = useState<string | null>(null)
  const [sitesRefreshError, setSitesRefreshError] = useState<string | null>(null)
  /** The latest sites refresh asked for: only its outcome sets sitesRefreshError and ends sitesFetching. */
  const sitesRefreshes = useRef(0)
  /** A sites refresh runs (arriving on the tab or its Refresh): the tab spins, and says it has nothing only after. */
  const [sitesFetching, setSitesFetching] = useState(false)

  // The selection only counts while its goal exists and its tab is open; otherwise the board shows. Tasks and a
  // session's thread are their own values in the setting and never a goal, so they leave `selected` null and show
  // through `view`.
  // The tab a pick is opening shows open over the goals as read, not written into them: a read made while the write
  // still waits (before main's launch has finished, for seconds) would close it again and drop the view to the board.
  const shownGoals = useMemo(
    () => (opening ? goals.map((g) => (g.id === opening && !g.tabOpen ? { ...g, tabOpen: true } : g)) : goals),
    [goals, opening],
  )
  useEffect(() => {
    if (opening && goals.some((g) => g.id === opening && g.tabOpen)) setOpening(null)
  }, [goals, opening])
  // After a launch that failed only the board's lists can be read, so the board shows whatever was stored or picked.
  const stored = launchError !== null ? BOARD : viewFromKey(selectedSetting)
  const selected = (stored.kind === 'goal' && shownGoals.find((g) => g.id === stored.id && g.tabOpen)) || null
  const shownKey =
    stored.kind === 'for-you' || stored.kind === 'agents' || stored.kind === 'sites' || stored.kind === 'session'
      ? viewKey(stored)
      : selected
        ? selected.id
        : 'board'
  const view = useMemo<View>(() => (selected ? goalView(selected.id) : viewFromKey(shownKey)), [shownKey, selected?.id]) // eslint-disable-line react-hooks/exhaustive-deps
  /** When each card was marked done here (by card key), until reopened: the rows may not show it yet. */
  const doneAt = useRef(new Map<string, string>())
  /** Worktrees a cleanup is running for, by path: a second done in the same worktree waits for none and starts none. */
  const cleaning = useRef(new Set<string>())
  const selectedRef = useRef<string | null>(null)
  selectedRef.current = selected?.id ?? selectedSetting
  const detailRef = useRef<GoalDetail | null>(null)

  const running = useRef(false)
  /** The refresh still owed: whether it must reload the selected goal's detail. */
  const queued = useRef<{ detail: boolean } | null>(null)

  /**
   * Reloads goals and, when asked, the selected goal's runs, requests and new events. Events load incrementally:
   * after the first load only events past the highest cursor held are fetched and appended. Requests that arrive
   * while one runs fold into a single further pass.
   */
  const refresh = useCallback(
    async (opts: { detail: boolean; goals?: Goal[] } = { detail: true }) => {
      queued.current = { detail: (queued.current?.detail ?? false) || opts.detail }
      if (running.current) return
      running.current = true
      // A goals list the caller has just read stands in for this run's first read of it.
      let inHand = opts.goals
      try {
        while (queued.current) {
          const wantDetail = queued.current.detail
          queued.current = null
          const list = inHand ?? (await bridge.goals.list())
          inHand = undefined
          setGoals(list)
          const id = selectedRef.current
          const goal = id ? list.find((g) => g.id === id) : undefined
          if (!goal) {
            detailRef.current = null
            setDetail(null)
            continue
          }
          const loaded = detailRef.current?.goalId === goal.id ? detailRef.current : null
          if (loaded && !wantDetail) continue
          const after = loaded?.lastCursor ?? 0
          // Files are read on every detail load: main rereads only those whose stat moved since recorded.
          const [runs, fresh, pending, decisions, files, comparisons] = await Promise.all([
            bridge.runs.listForGoal(goal.id),
            bridge.runs.events(goal.id, after),
            bridge.pending.list(goal.id),
            bridge.decisions.list(goal.id),
            bridge.artifacts.current(goal.id),
            bridge.comparisons.list(goal.id),
          ])
          // The selection moved while this loaded: drop it and load the new goal instead.
          if (selectedRef.current !== goal.id) {
            queued.current = { detail: true }
            continue
          }
          const next: GoalDetail = {
            goalId: goal.id,
            runs: keep(loaded?.runs, runs),
            pending: keep(loaded?.pending, pending),
            decisions: keep(loaded?.decisions, decisions),
            files: keep(loaded?.files, files),
            comparisons: keep(loaded?.comparisons, comparisons),
            events: loaded && fresh.length > 0 ? loaded.events.concat(fresh) : (loaded?.events ?? fresh),
            lastCursor: fresh.reduce((max, e) => Math.max(max, e.cursor), after),
          }
          // Nothing new: keep the state as it is, so nothing re-renders.
          const same = (k: 'runs' | 'pending' | 'decisions' | 'files' | 'comparisons') => next[k] === loaded?.[k]
          const unchanged = same('runs') && same('pending') && same('decisions') && same('files') && same('comparisons')
          if (loaded && fresh.length === 0 && unchanged) continue
          detailRef.current = next
          setDetail(next)
        }
        setRefreshError(null)
      } catch (err) {
        setRefreshError(errorMessage(err))
      } finally {
        running.current = false
      }
    },
    [bridge],
  )

  useEffect(() => {
    let live = true
    void bridge.settings.get(SELECTED_KEY).then(async (s) => {
      if (!live) return
      const key = viewKey(viewFromKey(s))
      setSelectedSetting(key)
      selectedRef.current = key
      // The goals first, with the lists below: the shell shows on them, while a restored goal's detail, read after,
      // waits for main's launch. A first read that failed still opens the shell, with its error.
      const list = await bridge.goals.list().catch((err: unknown) => {
        if (live) setRefreshError(errorMessage(err))
        return undefined
      })
      if (!live) return
      if (list) setGoals(list)
      setReady(true)
      await refresh({ detail: true, goals: list })
    })
    // Outside sessions tracked on the board: loaded now and again whenever main lists, reads, files or updates one.
    const loadOutside = () =>
      bridge.outside.list().then(
        (rows) => live && setOutside((old) => keep(old, rows)),
        (err: unknown) => live && setRefreshError(errorMessage(err)),
      )
    void loadOutside()
    // Goal-less runs on the board: loaded now and again whenever one starts, changes state, is filed or marked done.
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
    // A run change for another goal only moves the board and tabs; the open goal's detail stays as loaded.
    const off = bridge.onChange((e) => {
      if (e.kind === 'goals') void refresh({ detail: !e.goalId || e.goalId === selectedRef.current })
      if (e.kind === 'outside') void loadOutside()
      // Replying to an outside session files it as a goal-less run, so outside changes can move rows between the two.
      if (e.kind === 'sessions' || e.kind === 'outside') void loadSessions()
      // A todo's source title and whether it opens come from the outside sessions, so their changes reload todos too.
      if (e.kind === 'outside' || e.kind === 'todos') void loadTodos()
      // A group's counts change with its todos, and its Home group (Open on Home) with the board.
      if (e.kind === 'todos' || e.kind === 'board') void loadTaskGroups()
      if (e.kind === 'foryou') void loadForYou()
      if (e.kind === 'board') void loadBoard()
    })
    // Only the goals' summaries carry times; a hidden window has nobody to show them to.
    const timer = setInterval(() => {
      if (!document.hidden) void refresh({ detail: false })
    }, REFRESH_EVERY_MS)
    return () => {
      live = false
      off()
      clearInterval(timer)
    }
  }, [bridge, refresh])

  // Standing agents are read only while the Agents tab shows: once on arriving there, then on every 'standing'
  // broadcast until it is left. Arriving also asks main to fetch the cloud sources when its last fetch is stale (Codex
  // Cloud is fetched when the tab opens, not polled); a fetch that changes the list broadcasts, which rereads it. What
  // was read stays held for the next arrival, so the tab never paints empty.
  const readStanding = useCallback(
    () =>
      bridge.standing.list().then(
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
  const agentsShown = view.kind === 'agents'
  useEffect(() => {
    if (!agentsShown) return
    // Listening first, so the refresh's own broadcast is heard.
    const off = bridge.onChange((e) => {
      if (e.kind === 'standing') void readStanding()
    })
    void readStanding()
    void refreshStanding(false)
    return off
  }, [bridge, agentsShown, readStanding, refreshStanding])
  // Running now also lists the background jobs of sessions filed under goals, whatever the goal's status (one marked
  // done keeps its jobs running): one read on arriving, again on each 'goals' broadcast (every run change, its jobs
  // included) and each 'outside' one (a host process exiting changes what the jobs show), and on Refresh. A streaming
  // run broadcasts many times a second, so reads never overlap: one runs, and any number of asks meanwhile queue a
  // single read after it.
  useEffect(() => {
    if (!agentsShown) return
    let live = true
    let reading = false
    let queued = false
    const read = (): void => {
      if (reading) {
        queued = true
        return
      }
      reading = true
      void bridge.standing
        .goalJobs()
        .then(
          (next) => {
            if (!live) return
            setGoalJobs((old) => keep(old, next))
            setGoalJobsError(null)
          },
          (err: unknown) => live && setGoalJobsError(errorMessage(err)),
        )
        .finally(() => {
          reading = false
          if (queued && live) {
            queued = false
            read()
          }
        })
    }
    const off = bridge.onChange((e) => {
      if (e.kind === 'goals' || e.kind === 'outside') read()
    })
    readGoalJobs.current = read
    read()
    return () => {
      live = false
      readGoalJobs.current = () => {}
      off()
    }
  }, [bridge, agentsShown])
  const standingErrors = useMemo(
    () => [...new Set([standingRefreshError, standingReadError, goalJobsError].filter((e): e is string => e !== null))],
    [standingRefreshError, standingReadError, goalJobsError],
  )

  // Published sites follow the standing agents' rules: read only while the Sites tab shows, once on arriving (with a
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
  // As with standing: a forced refresh replaces one still running, and only the latest request's outcome counts.
  const refreshSites = useCallback(
    (force: boolean) => {
      const asked = ++sitesRefreshes.current
      const latest = () => asked === sitesRefreshes.current
      setSitesFetching(true)
      // Busy until the list it may have changed is read here too: a change's broadcast and its read may land after the
      // refresh answers, and the tab must not say it has nothing in between.
      return bridge.sites
        .refresh(force)
        .then(
          () => latest() && setSitesRefreshError(null),
          (err: unknown) => latest() && setSitesRefreshError(errorMessage(err)),
        )
        // Only while the tab still shows: the next arrival reads anyway.
        .then(() => (sitesShownRef.current ? readSites() : undefined))
        .finally(() => latest() && setSitesFetching(false))
    },
    [bridge, readSites],
  )
  const sitesShown = view.kind === 'sites'
  const sitesShownRef = useRef(sitesShown)
  sitesShownRef.current = sitesShown
  useEffect(() => {
    if (!sitesShown) return
    // Listening first, so the refresh's own broadcast is heard. A session filed, renamed or moved ('goals', 'outside')
    // changes the session a row links to, which main names at each read; a running goal broadcasts many times a
    // second, so those read at most once per SITES_SESSION_READ_MS, never put off for longer by later broadcasts.
    let pending: ReturnType<typeof setTimeout> | undefined
    const off = bridge.onChange((e) => {
      if (e.kind === 'sites') void readSites()
      else if ((e.kind === 'goals' || e.kind === 'outside') && pending === undefined) {
        pending = setTimeout(() => {
          pending = undefined
          void readSites()
        }, SITES_SESSION_READ_MS)
      }
    })
    void readSites()
    void refreshSites(false)
    return () => {
      clearTimeout(pending)
      off()
    }
  }, [bridge, sitesShown, readSites, refreshSites])
  const sitesErrors = useMemo(
    () => [...new Set([sitesRefreshError, sitesReadError].filter((e): e is string => e !== null))],
    [sitesRefreshError, sitesReadError],
  )

  /**
   * Shows a view: the board, Tasks, or a goal (opening its tab if it was closed). Persists the choice. An intent
   * rides along once (a voice-started session's words); a navigation without one clears any not yet consumed. The view changes
   * here at once and the writes follow: before main's launch has finished they wait for it, and a click on the early
   * board must not look dead meanwhile.
   */
  const select = useCallback(
    async (next: View, withIntent: ViewIntent | null = null) => {
      const key = viewKey(next)
      setSelectedSetting(key)
      setOpenedKey(key)
      setPickedEarly(!launched)
      setIntent(withIntent ? { key, intent: withIntent } : null)
      selectedRef.current = key
      if (detailRef.current?.goalId !== key) {
        detailRef.current = null
        setDetail(null)
      }
      const goal = next.kind === 'goal' ? goals.find((g) => g.id === next.id) : undefined
      if (goal && !goal.tabOpen) {
        // Its tab shows open at once (shownGoals); a write that fails shows the real tabs again.
        setOpening(goal.id)
        await bridge.goals.setTabOpen(goal.id, true).catch((err: unknown) => {
          setOpening((id) => (id === goal.id ? null : id))
          throw err
        })
      }
      await bridge.settings.set(SELECTED_KEY, key)
      await refresh()
    },
    [bridge, goals, refresh, launched],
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

  // An orbit:// link shows its session's thread. Main holds the newest link until it is taken: taken once the first load
  // is in, so the stored selection that load applies cannot replace the link's, and again each time a link arrives.
  // selectLatest keeps that to one take per load rather than one per goals change.
  const selectLatest = useRef(select)
  selectLatest.current = select
  useEffect(() => {
    if (!ready) return
    const take = (): void =>
      void act(async () => {
        const key = await bridge.pendingNavigate()
        if (key === null) return
        const ref = sessionFromKey(key)
        if (ref) await selectLatest.current(sessionView(ref))
        else console.warn(`[orbit] ignored a link to ${key}: not a session key`)
      })
    const off = bridge.onNavigate(take)
    take()
    return off
  }, [ready, bridge, act])

  const clearFocus = useCallback(() => setFocus(null), [])
  const consumeIntent = useCallback(() => setIntent(null), [])

  /** Calls fn with the selected goal's id; rejects when no goal is selected. */
  const withGoal = <T,>(fn: (goalId: string) => Promise<T>): Promise<T> =>
    selected ? fn(selected.id) : Promise.reject(new Error('No goal selected'))

  /** Whether another card open on the board, as it stands now, works in `row`'s worktree. */
  const shared = (row: OutsideRow) => worktreeShared(row, [...outside, ...sessionRows], boardLayout, doneAt.current, Date.now())

  /** The selected goal's detail, once it is the one loaded. */
  const shownDetail = detail && selected && detail.goalId === selected.id ? detail : null

  return {
    // Ready once the stored layout, labels and rail width are applied too, so the shell never shows its defaults first.
    ready: ready && layout.ready && topLabels.ready && railLabels.ready && railWidth.ready,
    /** Main's launch has finished; until then a goal's runs and a session's thread are not read. */
    launched,
    /**
     * The view on screen still waits on main's launch, behind the checking line: a session until the launch has
     * finished, and a goal until its detail is in when it was restored or picked before then.
     */
    awaitsLaunch:
      view.kind === 'session' ? !launched : selected !== null && shownDetail === null && (!launched || pickedEarly),
    error: actionError ?? launchError ?? refreshError,
    goals: shownGoals,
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
    selected,
    /** What the content area shows: the board, Tasks, or the selected goal (only while its tab is open). */
    view,
    /** The one-shot intent of the last navigation, while its view shows and until consumeIntent clears it. */
    intent: intent && intent.key === viewKey(view) ? intent.intent : null,
    consumeIntent,
    /** Whether Chad navigated to the view on screen himself (a click, a link), not the view restored at launch. */
    opened: openedKey !== null && openedKey === viewKey(view),
    detail: shownDetail,
    select,
    /** The hit the open goal should scroll to, while it has not yet. */
    focus: focus && selected?.id === focus.goalId ? focus : null,
    /** Opens a search hit's goal (reopening a closed tab) and, for anything but the goal itself, marks the hit. */
    openHit: (hit: SearchHit) => {
      setFocus(hit.kind === 'goal' ? null : { goalId: hit.goalId, kind: hit.kind, refId: hit.refId })
      return act(() => select({ kind: 'goal', id: hit.goalId }))
    },
    clearFocus,
    setLayout: (next: Layout) => layout.write(next, [[LAYOUT_KEY, next]]),
    setTopLabels: (next: NavLabels) => topLabels.write(next, [[TOP_LABELS_KEY, next]]),
    setRailLabels: (next: NavLabels) => railLabels.write(next, [[RAIL_LABELS_KEY, next]]),
    setRailWidth: (next: number) => railWidth.write(next, [[RAIL_WIDTH_KEY, String(next)]]),
    close: (id: string) =>
      act(async () => {
        await bridge.goals.setTabOpen(id, false)
        if (selectedRef.current === id) await select(BOARD)
      }),
    reorder: (ids: string[]) => {
      // Show the new order at once; main's broadcast confirms it, and a failure reloads the real order.
      setGoals((list) => list.map((g) => (ids.includes(g.id) ? { ...g, tabPosition: ids.indexOf(g.id) } : g)))
      return act(() =>
        bridge.goals.reorder(ids).catch((err: unknown) => {
          void refresh({ detail: false })
          throw err
        }),
      )
    },
    update: (id: string, patch: GoalPatch) => bridge.goals.update(id, patch),
    /** Opening resolves or rejects to the card, which shows its own error. */
    openOutside: (id: string) => bridge.outside.open(id),
    /** Opens a board session's thread. */
    viewSession: (ref: SessionRef) => act(() => select(sessionView(ref))),
    /** Opens a goal's page at one of its runs, as a search hit on the run does (reopening a closed tab). */
    viewGoalRun: (goalId: string, runId: string) => {
      setFocus({ goalId, kind: 'run', refId: runId })
      return act(() => select(goalView(goalId)))
    },
    /** Restarts into the downloaded update; a failure shows on the error line like any action's. */
    installUpdate: () => act(() => bridge.updates.install()),
    /**
     * Starts a session from the board's composer; opens its thread unless Settings says to run it in the background.
     * Started by voice, its thread always opens and its voice carries on there. Rejects to the composer.
     */
    startSession: async (input: NewSession, voice?: VoiceStart) => {
      const open = await opensStarted(bridge.settings, voice)
      const run = await bridge.sessions.start(input)
      if (open) await select(sessionView({ type: 'run', id: run.id }), voice ? { voice } : null)
    },
    /** Files a board session (an outside session or a goal-less run) under a goal; resolves or rejects to its card. */
    fileRow: (row: OutsideRow, goalId: string) => (row.kind === 'run' ? bridge.sessions.file(row.id, goalId) : bridge.outside.file(row.id, goalId)),
    /**
     * Marks a board session done, or not done; resolves or rejects to its card. Done also cleans up the worktree the
     * session ran in, once no other card still open on the board works in it (the last one marked done cleans up):
     * removed when nothing would be lost, else kept for the confirm. By the time cleanup settles the done card has
     * moved to Previous work as a new card, so a cleanup failure shows as the app's error. `recorded` runs once the
     * mark itself is saved, before any cleanup (the thread view leaves for the board then, not seconds later). A row whose
     * folder the lists could not read (worktreeUnchecked) has its worktree read by main first (board.worktreeOf).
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
      // A folder the lists could not read (worktreeUnchecked) is read now, with Chad's own access, before anything else.
      let tree = row.worktree
      if (!tree && row.worktreeUnchecked) {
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
     * showed asks again with the new counts.
     */
    removeWorktree: async () => {
      const head = keptWorktrees[0]
      if (!head) return
      if (shared(head.row)) throw new Error('A card open on the board works in this worktree now, so it stays.')
      const now = await bridge.board.cleanUpWorktree(rowRef(head.row), false)
      if (now.status === 'kept') {
        if (grew(head.cleanup, now)) {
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
    /** A new goal for a folder of outside sessions; stays on the board to keep sorting. */
    createGoalForOutside: (input: NewGoal) => bridge.goals.create(input),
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
    dissolveTaskGroup: (id: string) => bridge.tasks.dissolveGroup(id),
    moveTodo: (todoId: string, groupId: string | null) => bridge.tasks.move(todoId, groupId),
    groupSimilar: () => bridge.tasks.groupSimilar(),
    undoTaskBatch: (batchId: string) => bridge.tasks.undoBatch(batchId),
    screenTaskGroup: (groupId: string) => bridge.tasks.screen(groupId),
    previewTaskSend: (groupId: string) => bridge.tasks.sendPreview(groupId),
    sendTaskGroup: (req: SendRequest) => bridge.tasks.send(req),
    /** Why the Tasks session is paused, or null while it runs. */
    forYouPaused,
    /** Standing agents for the Agents tab, read while it shows; null until the first read there. */
    standing,
    /** Why the last standing read, the latest refresh and the last goalJobs read failed, each until its own next success. */
    standingErrors,
    /** Sessions filed under goals with background jobs that may still run, for Running now; read while the Agents tab shows. */
    goalJobs,
    /**
     * Fetches the cloud sources again, whatever their age, replacing a refresh still running, then reads the list again,
     * and reads the goals' jobs again: main broadcasts only a change, so a read that failed would otherwise stay on
     * screen. Never rejects: a failure shows in standingErrors.
     */
    refreshStanding: () => {
      readGoalJobs.current()
      return refreshStanding(true).then(() => readStanding())
    },
    /** Opens a standing agent (or one of its runs) in its app or on the web; rejects to the row, which shows why. */
    openStanding: (key: string, runId?: string) => bridge.standing.open(key, runId),
    /** Published sites for the Sites tab, read while it shows; null until the first read there. */
    sites,
    /** Why the last sites read and the latest refresh failed, each until its own next success. */
    sitesErrors,
    /** A sites refresh runs (arriving on the tab, or Refresh): only the latest one's end clears it. */
    sitesFetching,
    /**
     * Fetches the network sources again, whatever their age, replacing a refresh still running, then reads the list
     * again (main broadcasts only a change). Never rejects: a failure shows in sitesErrors.
     */
    refreshSites: () => refreshSites(true),
    /** Opens a site's address in the browser; rejects to the row, which shows why. */
    openSite: (key: string) => bridge.sites.open(key),
    changeSiteTitle: (collectionKey: string, id: string, title: string) => bridge.sites.changeTitle(collectionKey, id, title),
    changeSiteAddress: (collectionKey: string, id: string, name: string, confirmed: boolean) => bridge.sites.changeAddress(collectionKey, id, name, confirmed),
    /** Tell Tasks and Retry resolve or reject to the tab; main's broadcasts refresh the list and the pause. */
    tellForYou: (text: string) => bridge.foryou.tell(text),
    resumeForYou: () => bridge.foryou.resume(),
    markDone: (id: string) => act(() => bridge.goals.markDone(id)),
    reopen: (id: string) => act(() => bridge.goals.reopen(id)),
    answer: (pendingId: string, answer: RequestAnswer) => bridge.pending.answer(pendingId, answer),
    send: async (action: SendAction, text: string, images: Attachment[], command?: string) => {
      if (!selected) throw new Error('No goal selected')
      await sendMessage(bridge.runs, selected, action, text, images, command)
    },
    /** Resolves or rejects to the composer, which shows its own error. */
    previewHandoff: (fromRunId: string) => withGoal((goalId) => bridge.runs.previewHandoff(goalId, fromRunId)),
    /** Comparison previews and starts resolve or reject to the caller, which shows its own error. */
    previewOpinion: (runId: string) => withGoal((goalId) => bridge.comparisons.previewOpinion(goalId, runId)),
    previewReview: (target: CompareTarget) => withGoal((goalId) => bridge.comparisons.previewReview(goalId, target)),
    startComparison: (req: CompareRequest) =>
      withGoal(async (goalId) => {
        await bridge.comparisons.start(goalId, req)
      }),
    /** Adopting findings resolves or rejects to the panel, which shows its own error. */
    adopt: async (reviewRunId: string, findingIds: string[], requestId: string) => {
      await bridge.comparisons.adopt(reviewRunId, findingIds, requestId)
    },
    snapshotText: bridge.comparisons.snapshotText,
    revealSnapshot: (comparisonId: string) => act(() => bridge.comparisons.revealSnapshot(comparisonId)),
    stop: (runId: string) => act(() => bridge.runs.interrupt(runId)),
    // Each rejects with why, which the run's model and effort menus and Fast toggle show beside themselves.
    setFast: (runId: string, fast: boolean) => bridge.runs.setFast(runId, fast),
    setEffort: (runId: string, effort: string) => bridge.runs.setEffort(runId, effort),
    setModel: (runId: string, model: string) => bridge.runs.setModel(runId, model),
    /** Resolves or rejects to the run log, which locks its buttons and shows its own error. */
    resolveDelivery: bridge.runs.resolveDelivery,
    /** Decision actions resolve or reject to the caller, which shows its own error beside the decision. */
    recordDecision: (text: string) => withGoal((goalId) => bridge.decisions.addOwn(goalId, text)),
    confirmDecision: (id: string, text?: string) => bridge.decisions.confirm(id, text),
    dismissDecision: (id: string) => bridge.decisions.dismiss(id),
    openExternal: (url: string) => act(() => bridge.openExternal(url)),
    openLink: (href: string, folder: string | null) => act(() => bridge.openLink(href, folder)),
    /** Records that the run's final output was seen; a failure shows like any action error. */
    markSeen: (runId: string) =>
      bridge.runs.markSeen(runId).catch((err: unknown) => setActionError(errorMessage(err))),
  }
}
