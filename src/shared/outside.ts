import { oneLine } from './text'
import { knownNames } from './jobs'
import { PROVIDER_TRAITS } from './providerTraits'
import { OUTSIDE_STALE_AFTER_MS, liveBackgroundJobs, needsYouReason, turnLive } from './status'
import type { BackgroundJob, NeedsYouReason, OutsideRow, Provider, Run, RunOutside, RunStatus, SessionHit, StartedIn } from './types'

/** Claude's slash-command echo wrappers at the start of a prompt, as the CLI records them. */
export const LEADING_COMMAND_TAG = /^\s*<(command-name|command-message|command-args)>([\s\S]*?)<\/\1>/

/**
 * A session's first message as one plain line. Claude records a slash command as wrapper tags
 * (<command-message>, <command-name>/x</command-name>, <command-args>y</command-args>); those read as "/x y". Any
 * other text, markup included, is kept as written.
 */
export function outsideLine(text: string, max = Infinity): string {
  const parts: Record<string, string> = {}
  let rest = text
  for (let m = LEADING_COMMAND_TAG.exec(rest); m; m = LEADING_COMMAND_TAG.exec(rest)) {
    parts[m[1]!] = m[2]!.trim()
    rest = rest.slice(m[0].length)
  }
  const name = parts['command-name']
  const head = name ? [name.startsWith('/') ? name : `/${name}`, parts['command-args'] ?? ''].join(' ') : (parts['command-message'] ?? '')
  return oneLine(`${head} ${rest}`, max)
}

/** A path written from ~ (`~`, `~/work`) as the absolute path; any other path as it is. homeRelative's inverse. */
export const expandHome = (path: string, home: string): string =>
  path === '~' || path.startsWith('~/') ? `${home}${path.slice(1)}` : path

/** A folder under the home folder shown from ~; any other folder as it is. */
export function homeRelative(folder: string, home: string): string {
  const base = home.replace(/\/+$/, '')
  if (!base) return folder
  if (folder === base) return '~'
  return folder.startsWith(`${base}/`) ? `~${folder.slice(base.length)}` : folder
}

/** A run's status as the last turn a board card reads. */
export const LAST_TURN: Record<RunStatus, NonNullable<OutsideRow['lastTurn']>> = {
  starting: 'in_progress',
  running: 'in_progress',
  idle: 'completed',
  completed: 'completed',
  interrupted: 'interrupted',
  failed: 'failed',
}

/** Where each kind of outside session lives, as a sentence names it. */
export const OUTSIDE_PLACE: Record<StartedIn, string> = { claude: 'Claude', codex_app: 'the Codex app', terminal: 'a terminal' }

/**
 * Where a listed session was started: a CLI entry point (Claude's `cli`, Codex's `cli` source) is a terminal; any
 * other is the provider's app (Claude desktop; the Codex app, which records as `vscode`). A Gemini session is the
 * Antigravity CLI's, so a terminal.
 */
export function startedIn(provider: Provider, entrypoint?: string | null, source?: string): StartedIn {
  if (provider === 'claude') return entrypoint === 'cli' ? 'terminal' : 'claude'
  if (provider === 'codex') return source === 'cli' ? 'terminal' : 'codex_app'
  return 'terminal'
}

/** An outside session written to more recently than this may still be in use where it started. */
export const OUTSIDE_QUIET_MS = 2 * 60_000

/** A filed outside session Orbit only observes: started outside and not (yet) continued in Orbit. */
export const isObserved = <T extends Pick<Run, 'outside'>>(run: T): run is T & { outside: RunOutside } =>
  !!run.outside && !run.outside.driven

/** Whether Orbit drives the run now. A tracked session's current ownership takes precedence over its origin. */
export const isOrbitDriven = (run: Pick<Run, 'origin'> & Partial<Pick<Run, 'outside'>>): boolean =>
  run.outside?.driven ?? (run.origin === 'orbit')

/** The model of a filed outside session: Orbit cannot tell which one it used. */
export const UNKNOWN_MODEL = 'unknown'

/** Why a continue waits: a turn in progress where it runs, a write in the last 2 minutes, or no readable record. */
export type ContinueBlockReason = 'working' | 'recent' | 'unreadable'

interface ContinueBlock {
  reason: ContinueBlockReason
  /** What the composer and a refused continue say. */
  message: string
}

/**
 * Why Orbit may not continue an observed outside session now (a reason code and the copy that says it), or null when
 * it may: only once its record shows the last turn ended (completed, interrupted or failed) and nothing written for
 * OUTSIDE_QUIET_MS, so Orbit never writes beside the official app or terminal mid-turn. A turn left in progress
 * blocks however old it is while the session may still be live where it runs; once its process is known gone, the
 * turn never finishes and the record's other checks decide. A turn that ended with background jobs still
 * running blocks as working too (its process wakes when they end), while they count (liveBackgroundJobs).
 */
export function continueBlock(run: Pick<Run, 'outside'>, now: number): ContinueBlock | null {
  if (!isObserved(run)) return null
  const outside = run.outside
  if (outside.lastTurn === 'in_progress' && outside.processRunning !== false) {
    const place = OUTSIDE_PLACE[outside.startedIn]
    // Live, it works; silent with no process signal, it reads stopped, yet may run still, so Orbit keeps out.
    const message = turnLive(outside.processRunning, outside.recordActivityAt, now) ? `Still working in ${place}` : `Its last turn never finished in ${place}`
    return { reason: 'working', message }
  }
  if (outside.lastTurn === null || outside.recordActivityAt === null) return { reason: 'unreadable', message: "Orbit cannot read this session's record" }
  if (liveBackgroundJobs(outside.jobs, outside.recordActivityAt, now).length) {
    return { reason: 'working', message: `Working in background in ${OUTSIDE_PLACE[outside.startedIn]}` }
  }
  if (now - Date.parse(outside.recordActivityAt) < OUTSIDE_QUIET_MS) return { reason: 'recent', message: 'Active in the last 2 minutes' }
  return null
}

/**
 * A tracked session's latest activity (ISO): its record's newest write once read (a transcript's file time can move
 * without a new turn), else its listed activity.
 */
export const activityAt = (row: Pick<OutsideRow, 'recordActivityAt' | 'lastActivityAt'>): string => row.recordActivityAt ?? row.lastActivityAt

/** When a session last did anything, recorded or listed (epoch ms): a done mark holds until this passes it. */
export const workedAt = (row: Parameters<typeof activityAt>[0]): number => Math.max(Date.parse(activityAt(row)), Date.parse(row.lastActivityAt))

/** A new event brings a completed session back to the board. */
export const markHolds = (at: string | null | undefined, row: Parameters<typeof workedAt>[0]) =>
  !!at && Date.parse(at) >= workedAt(row)

/** A session as a line names it: its title, else its first message. */
export const rowTitle = (row: Pick<OutsideRow, 'title' | 'firstMessage'>): string => row.title ?? row.firstMessage

/** Sessions a search shows at most; a longer query narrows to the rest. */
export const SESSION_HITS_MAX = 20

/** What a search result needs of a session's board row. */
export type SessionLine = Pick<OutsideRow, 'id' | 'kind' | 'provider' | 'route' | 'title' | 'firstMessage' | 'folder' | 'recordActivityAt' | 'lastActivityAt'>

/** A session as a search result: named, placed and dated as its board row is. */
export const sessionHit = (row: SessionLine): SessionHit => ({
  id: row.id,
  kind: row.kind,
  provider: row.provider,
  ...(row.route ? { route: row.route } : {}),
  title: rowTitle(row),
  folder: row.folder,
  activityAt: activityAt(row),
})

/** The board's columns, oldest work first: placed by time and by what the work waits on, never by a click. */
export type BoardColumn = 'previous' | 'recent' | 'working' | 'needs_you'

/** Work active this recently is in Recent · Idle; older is Previous work. */
export const RECENT_MS = 24 * 3_600_000
/** Sessions quiet longer than this leave the board (search still finds them). */
export const PREVIOUS_MS = 30 * 24 * 3_600_000

export function nextPlacementChange(row: OutsideRow, now: number): number {
  if (row.managedReview) return Infinity
  const at = Date.parse(activityAt(row))
  const thresholds = [at + RECENT_MS, at + PREVIOUS_MS]
  if (row.lastTurn === 'in_progress' && row.processRunning === null) thresholds.push(at + OUTSIDE_STALE_AFTER_MS)
  return Math.min(Infinity, ...thresholds.filter(time => time > now))
}

/**
 * Where a card sits: its column; output Chad has not looked at yet; marked done by Chad
 * (a session he is finished with); how many jobs run while it works in background (its turn ended, jobs it started
 * still run), 0 otherwise. Null: not shown.
 */
export interface Placement {
  column: BoardColumn
  unseen: boolean
  done: boolean
  background: number
  /** The names of those jobs, as far as they are known; absent when none is. */
  jobs?: string[]
  /** In Needs you: why it waits, when known; absent otherwise. */
  reason?: NeedsYouReason
}

/** A Needs you placement (`base`, a plain one by default) with why it waits, when that is known. */
const needsYouPlacement = (
  reason: NeedsYouReason | undefined,
  base: Placement = { column: 'needs_you', unseen: false, done: false, background: 0 },
): Placement => (reason ? { ...base, reason } : base)

/**
 * Where a tracked session sits, from its record. Off the board after PREVIOUS_MS of quiet, unless pinned (Chad pinned it,
 * or the group it is in). Previous work once Chad marks it done, until it is active again. A pinned session never sits in
 * Previous work (Chad, 2026-12-12): idle, aged or marked done, it stays in Recent Work until it is unpinned, its done mark
 * still showing. Needs you while its record says it waits on him, and Working while its
 * last turn is live (turnLive: its process runs, or for Codex its record was written lately), each for up to RECENT_MS
 * of quiet; then
 * Recent Work within RECENT_MS and Previous Work after. A session whose turn ended with background jobs still running
 * is Working in background while those jobs count (liveBackgroundJobs: its record or an agent written lately). Unseen: it finished
 * after Chad last looked. The dot's one conversation (oneConversation) is never finished with: however long it has been
 * quiet it waits in Needs you while its record says so, and idle sits in Recent Work, never Previous Work or off the
 * board; a done mark does not move it.
 */
export function sessionPlacement(
  row: OutsideRow, now: number, pinned = false, liveJobs?: readonly BackgroundJob[],
): Placement | null {
  // A live composer request still needs a decision. Keep a saved Done check reversible.
  const done = markHolds(row.markedDoneAt, row)
  if (row.managedReview) return { ...needsYouPlacement('approval'), done }
  const at = Date.parse(activityAt(row))
  const quiet = now - at
  const assistant = PROVIDER_TRAITS[row.provider].oneConversation
  if (!assistant) {
    if (quiet >= PREVIOUS_MS && !pinned) return null
    // Marked done and nothing since (listed or recorded): Chad is finished with it, so it is previous work, unless pinned.
    if (done) {
      return { column: pinned ? 'recent' : 'previous', unseen: false, done: true, background: 0 }
    }
  }
  const live = quiet < RECENT_MS
  // What the dot waits on Chad for does not age away; a turn of its gone quiet still leaves Working.
  if (row.needsYou && (live || assistant)) return needsYouPlacement(row.waitingReason)
  if (row.lastTurn === 'in_progress' && live && turnLive(row.processRunning, activityAt(row), now)) {
    return { column: 'working', unseen: false, done: false, background: 0 }
  }
  // Its turn ended but jobs it started still run: working in background, until the record goes quiet for too long.
  const jobs = liveJobs ?? liveBackgroundJobs(row.jobs, row.recordActivityAt, now)
  if (jobs.length) {
    const names = knownNames(jobs)
    return { column: 'working', unseen: false, done: false, background: jobs.length, ...(names.length ? { jobs: names } : {}) }
  }
  const unseen = row.seenAt === null || Date.parse(row.seenAt) < at
  return { column: live || assistant || pinned ? 'recent' : 'previous', unseen, done: false, background: 0 }
}

/** A tracked session on the board with its side sessions folded in: where its card sits, and when it was last active. */
export interface SessionFamily {
  row: OutsideRow
  placement: Placement
  /** Where the session itself would sit, its side sessions aside; its done is the session's own (each member has its own). */
  ownPlacement: Placement
  /** The newest activity (epoch ms) of the session or any of its side sessions. */
  at: number
  /** Its side sessions on the board, at any depth, newest first. */
  children: { row: OutsideRow; placement: Placement }[]
  /** The side session the card names and opens in Needs you (waitingMember); null when that is the session itself, or none waits. */
  waitingOn: OutsideRow | null
}

/** A card's sessions: the top session at its own placement (not the one a side session lifts the card to), then its side sessions. */
export const familyMembers = (family: Pick<SessionFamily, 'row' | 'ownPlacement' | 'children'>): SessionFamily['children'] => [
  { row: family.row, placement: family.ownPlacement },
  ...family.children,
]

/** The session a family's card opens: the side session waiting on Chad when one is, else its own. */
export const familyOpens = (family: Pick<SessionFamily, 'row' | 'waitingOn'>): OutsideRow => family.waitingOn ?? family.row

/**
 * The one member a card in Needs you names, opens and takes its reason from: of the members in Needs you, the one with
 * the most explicit reason (needsYouReason), the first in `members`' order among equals; one with no known reason (Claude
 * desktop's own flag) only when none has one. Undefined when none is in Needs you.
 */
export function waitingMember<T extends { placement: Placement }>(members: readonly T[]): T | undefined {
  const waiting = members.filter((m) => m.placement.column === 'needs_you')
  const reason = needsYouReason(...waiting.map((m) => m.placement.reason))
  return waiting.find((m) => m.placement.reason === reason)
}

/** It works live: a turn running, not only background jobs (a card says its step then, not its age). */
export const isLive = (p: Pick<Placement, 'column' | 'background'>): boolean => p.column === 'working' && !p.background

/**
 * Several working placements read as one: in background, with their jobs summed and joined, only when every one is.
 * With none working, not in background.
 */
export function liftWorking(working: Placement[]): Pick<Placement, 'background' | 'jobs'> {
  const background = working.every((p) => p.background) ? working.reduce((n, p) => n + p.background, 0) : 0
  const jobs = background ? working.flatMap((p) => p.jobs ?? []) : []
  return { background, ...(jobs.length ? { jobs } : {}) }
}

/**
 * Every tracked session on the board (sessionPlacement not null, a row `pinned` holds staying past PREVIOUS_MS and out of
 * Previous work), with its side sessions folded under it: a session
 * whose parent chain reaches a session on the board is a child of the topmost one, not a card of its own. A child whose
 * parent is not on the board (or not tracked, or in a parent cycle) is its own card. A card sits in Needs you when it or
 * a child waits on Chad (waitingMember picks which one it names, opens and takes its reason from), else Working when it or any child works (in background, with their jobs summed, only when every working one is), else Recent · Idle when a child is still there (not marked done, not aged out) though the session itself sits in Previous work, else where its own placement
 * puts it.
 */
export function sessionFamilies(rows: OutsideRow[], now: number, pinned?: (row: OutsideRow) => boolean): SessionFamily[] {
  const placed = new Map<string, PlacedSession>()
  for (const row of rows) {
    const placement = sessionPlacement(row, now, pinned?.(row) ?? false)
    if (placement) placed.set(row.id, { row, placement })
  }
  return familiesFromPlacements(placed)
}

export type PlacedSession = SessionFamily['children'][number]

/** Fold placed rows in their board order. Callers with a partial map include every connected placed row. */
export function familiesFromPlacements(placed: ReadonlyMap<string, PlacedSession>): SessionFamily[] {
  // The topmost placed ancestor of a row, or null when it has none (or its chain loops).
  const root = (row: OutsideRow): string | null => {
    const seen = new Set([row.id])
    let top: string | null = null
    for (let id = row.parentId; id && placed.has(id); id = placed.get(id)!.row.parentId) {
      if (seen.has(id)) return null
      seen.add(id)
      top = id
    }
    return top
  }
  const childrenOf = new Map<string, SessionFamily['children']>()
  const tops: { row: OutsideRow; placement: Placement }[] = []
  for (const member of placed.values()) {
    const top = root(member.row)
    if (!top) tops.push(member)
    else if (childrenOf.has(top)) childrenOf.get(top)!.push(member)
    else childrenOf.set(top, [member])
  }
  return tops.map(({ row, placement }) => {
    const children = (childrenOf.get(row.id) ?? []).sort((a, b) => Date.parse(activityAt(b.row)) - Date.parse(activityAt(a.row)))
    const at = Math.max(Date.parse(activityAt(row)), ...children.map((c) => Date.parse(activityAt(c.row))))
    const lifted = (column: BoardColumn, working: Placement[] = []): Placement => ({ column, unseen: false, done: false, ...liftWorking(working) })
    // Among equally explicit reasons the session itself comes first, then its side sessions newest first.
    const waiting = waitingMember([{ row, placement }, ...children])
    const working = [placement, ...children.map((c) => c.placement)].filter((p) => p.column === 'working')
    // An open side session in Recent holds the family there. A pinned child can sit in Recent with its done mark held.
    const recent = placement.column === 'previous' || placement.done
      ? children.filter((c) => c.placement.column === 'recent' && !c.placement.done)
      : []
    const family: Placement = waiting
      ? needsYouPlacement(waiting.placement.reason, lifted('needs_you'))
      : working.length
        ? lifted('working', working)
        : recent.length
          ? { ...lifted('recent'), unseen: recent.some((c) => c.placement.unseen) }
          : placement
    const waitingOn = waiting && waiting.row !== row ? waiting.row : null
    return { row, at, children, waitingOn, placement: family, ownPlacement: placement }
  })
}

/** The board family a session belongs to (as the top card or as a side session at any depth); null when it is not on the board. */
export function familyOf(families: SessionFamily[], id: string): SessionFamily | null {
  return families.find((f) => f.row.id === id || f.children.some((c) => c.row.id === id)) ?? null
}

/**
 * The side sessions of session `id` in its card's `family`, at any depth: every side session for the card's top session,
 * those whose parent chain runs through it for a side session, none for a session not in the family.
 */
export function sideSessionsUnder(family: SessionFamily, id: string): OutsideRow[] {
  return descendants(family.children.map((c) => c.row), id)
}

/** An open parent can be older than the board's cutoff. Follow recorded links even through quiet ancestors. */
export function managedReviewsUnder(rows: OutsideRow[], id: string): OutsideRow[] {
  const reviews = rows.filter(row => row.managedReview && row.id !== id)
  return reviews.length ? descendants(rows, id, reviews) : []
}

function descendants(rows: OutsideRow[], id: string, candidates = rows): OutsideRow[] {
  const byId = new Map(rows.map(row => [row.id, row]))
  return candidates.filter(row => descendsFrom(row, id, byId))
}

export function descendsFrom(row: OutsideRow, id: string, byId: ReadonlyMap<string, OutsideRow>): boolean {
  let parent = row.parentId
  // A malformed cycle cannot take more steps than there are rows.
  for (let left = byId.size; parent && left > 0; left--) {
    if (parent === id) return true
    parent = byId.get(parent)?.parentId ?? null
  }
  return false
}
