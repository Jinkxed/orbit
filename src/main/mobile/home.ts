import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename } from 'node:path'
import { arrangeBoard, boardFamilies, childPinKey, sessionToOpen } from '../../shared/board'
import { isRecord } from '../../shared/guards'
import { catalog, defaultEffort, effectiveModelVisibility, effortsFor, listedModels, MODELS_SHOWN_KEY, parseShown, visibleChoice } from '../../shared/models'
import { activityAt, familyMembers, isLive, markHolds, nextPlacementChange, rowTitle } from '../../shared/outside'
import { backgroundSnapshot, isActive, NEEDS_YOU_LABEL } from '../../shared/status'
import { isScratchName, SCRATCH } from '../../shared/thread'
import { CLI_PROVIDERS, type AgentChoice, type OutsideRow, type Provider, type Run } from '../../shared/types'
import { boardRows, boardRunTitle, firstLine, runActivity, runRows } from '../outside/file'
import type { DeliveryGuard } from '../providers/types'
import { heldOnBoard, startSession } from '../sessions'
import { oneDiscoveryPerAction } from '../skills/discover'
import { boardLayout, boardRevision, setPinned } from '../store/board'
import { stmt } from '../store/db'
import { externalSessionsOfRuns, RUN_SESSION_JOIN, type ExternalSession } from '../store/external'
import { boardWaitingReason, getRun, listBoardRuns, listOpenPendingForRun, runDoneMark, type BoardRun } from '../store/runs'
import { getSetting } from '../store/settings'
import { sessionTicketsRevision } from '../store/tickets'
import { assertFolder } from '../supervisor'
import { exploreLocked, exploreRequest, mobileExplore, mobileSearch, type MobileState, type SearchSession } from './explore'
import { excerpt, recordedText } from './exploreArtifacts'
import { attachmentHashInput, mobileAttachmentSupport, mobileMessage } from './message'
import { deliveryPending, deliveryRoom, retireInactiveDeliveries, withDeliveryReceipt } from './receipts'
import { mobileTheme } from './theme'
import { transcriptWindow } from './transcript'
import { type MobileDeps, mobileHomeReceipt, mobileRun, selected, targetOf, type SessionCompletion } from './run'
import { mobileTickets } from './tickets'
import { mobileWork } from './work'

const sections = { needs_you: 'Needs you', working: 'Working', recent: 'Recent · Idle', previous: 'Previous work' }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url')
const permissions = 'Auto · Agents can run some actions without asking.'
const denied = { status: 'denied' }
const unavailable = { status: 'unavailable' }

// A card can move between columns or groups without changing its identity. A
// replaced conversation or project must never receive its predecessor's draft.
const cardIds = new WeakMap<Run, string>()
function cardId(run: Run) {
  let id = cardIds.get(run)
  if (id === undefined) {
    id = run.id + ':' + digest([run.provider, run.nativeRef, run.folder])
    cardIds.set(run, id)
  }
  return id
}

// A truncated label must still decode as a Swift string.
function boardLabel(text: string, limit: number) {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
}

function choices(saved: AgentChoice | undefined, visible: readonly Provider[], overrides: string | null) {
  const available = (provider: Provider) => visible.includes(provider)
  const shown = effectiveModelVisibility(parseShown(overrides), !available('claude'), !available('gemini'),
    saved?.provider === 'gemini' ? saved.model : undefined)
  const preferred = saved && visibleChoice(saved, shown, available)
  const options = CLI_PROVIDERS.flatMap(provider => {
    if (provider === 'copilot') return []
    if (!available(provider)) return []
    const keep = preferred?.provider === provider ? preferred.model : undefined
    return listedModels(provider, shown, keep).filter(m => !m.route && !m.retired).map(m => {
      const first = m.id === keep
      const effort = first ? preferred!.effort : defaultEffort(m.id, provider)
      const fast = first && !!preferred?.fast
      const label = m.label + (provider === 'gemini' ? ' · Gemini' : '') + (fast ? ' · Fast' : '')
      const efforts = [...effortsFor(m.id, provider)]
      if (effort === null && efforts.length) efforts.unshift('Default')
      const wire = { id: digest([provider, m.id, fast]), label, efforts, effort: effort ?? (efforts.length ? 'Default' : '') }
      return { provider, model: m.id, first, fast, wire }
    }).sort((a, b) => Number(b.first) - Number(a.first)).slice(0, 16)
  }).sort((a, b) => Number(b.first) - Number(a.first))
  const models = options.map(m => m.wire)
  return { options, models, revision: digest([models, permissions]) }
}

function startChoices(deps: MobileDeps) {
  let previous: { models: ReturnType<typeof catalog>; config: string; choices: ReturnType<typeof choices> } | undefined
  return () => {
    const saved = deps.startingChoice?.()
    const visible = visibleProviders(deps)
    const overrides = getSetting(deps.db, MODELS_SHOWN_KEY)
    const models = catalog()
    const config = JSON.stringify([saved?.provider, saved?.model, saved?.effort, saved?.fast, visible, overrides])
    if (previous?.models !== models || previous.config !== config) {
      previous = { models, config, choices: choices(saved, visible, overrides) }
    }
    return previous.choices
  }
}

const scratchProject = { folder: SCRATCH, id: digest(SCRATCH), label: 'Scratch', witness: undefined }

function projects(deps: MobileDeps, runs: Run[], saved = getSetting(deps.db, 'composer.folder')) {
  const folders = new Map<string, string>()
  for (const run of runs) if (!folders.has(run.folder) && !isScratchName(basename(run.folder))) folders.set(run.folder, run.id)
  const list = [...folders.keys(), SCRATCH].sort((a, b) => Number(b === saved) - Number(a === saved))
  const recent = list.slice(0, 16)
  if (!recent.includes(SCRATCH)) recent.push(SCRATCH)
  return recent.map(folder => folder === SCRATCH ? scratchProject : ({
    folder, id: digest(folder), label: folder.replace(deps.home + '/', '~/'), witness: folders.get(folder),
  }))
}

type Project = ReturnType<typeof projects>[number]

function visibleProviders(deps: MobileDeps) {
  return CLI_PROVIDERS.filter(provider => provider !== 'copilot' && deps.providerShown?.(provider) !== false)
}

function canShow(deps: MobileDeps) {
  const visible = new Set<Provider>(visibleProviders(deps))
  return (run: Run, own: ExternalSession | null) =>
    targetOf(run, true) && visible.has(run.provider) && !heldOnBoard(deps, run, own)
}

type DisplayRun = Pick<BoardRun, 'run' | 'parentRef' | 'instruction' | 'waitingReason' | 'doneAt' | 'doneRevision'>
type Display = {
  runs: DisplayRun[]
  rows: () => OutsideRow[]
  layout: () => ReturnType<typeof boardLayout>
  allRows: () => OutsideRow[]
  sourceRows?: OutsideRow[]
}

function sameMembers(a: Set<string>, b: Set<string>) {
  if (a.size !== b.size) return false
  for (const id of a) if (!b.has(id)) return false
  return true
}

/** One connection shares eligible rows between Home, search and status. Holders with no snapshot are read each time. */
export function mobileDisplay(deps: MobileDeps) {
  const board = deps.displayBoard
  type Entries = ReturnType<NonNullable<MobileDeps['displayBoard']>['home']>['entries']
  type Holders = NonNullable<Parameters<typeof heldOnBoard>[3]>
  type Cached = { entries: Entries; providers: string; holders?: Holders; runs: Entries; eligible: WeakMap<Entries[number], boolean>; view: Display }
  const cache: [Cached?, Cached?] = []
  return (includeDone = false): Display => {
    if (!board) return freshView(deps, includeDone)
    const snapshot = board.home(includeDone)
    const visible = new Set<Provider>(visibleProviders(deps))
    const providers = [...visible].join(',')
    const current = deps.supervisor.boardHolders?.()
    const waiting = deps.held ? deps.held.boardWaiting?.() : new Set<string>()
    const holders = current && waiting && { ...current, replies: waiting }
    const before = cache[Number(includeDone)]
    const previous = before?.holders
    const sameHolders = !!previous && !!holders && sameMembers(previous.terminals, holders.terminals) &&
      sameMembers(previous.codex, holders.codex) && sameMembers(previous.replies, holders.replies)
    const sameScope = !!before && providers === before.providers && sameHolders
    const eligible = sameScope ? before.eligible : new WeakMap<Entries[number], boolean>()
    let runs = sameScope && snapshot.entries === before.entries ? before.runs : snapshot.entries.filter(entry => {
      const saved = eligible.get(entry)
      if (saved !== undefined) return saved
      const { run, own } = entry
      const show = !!targetOf(run, true) && visible.has(run.provider) && !heldOnBoard(deps, run, own, holders)
      eligible.set(entry, show)
      return show
    })
    // An unrelated outside row or holder may change without affecting phone eligibility.
    if (before && runs !== before.runs && runs.length === before.runs.length &&
        runs.every((entry, index) => entry === before.runs[index])) runs = before.runs
    const view = before?.runs === runs && before.view.sourceRows === snapshot.sourceRows ? before.view : {
      runs,
      rows: () => runs.map(entry => entry.row),
      layout: board.layout,
      allRows: snapshot.allRows,
      sourceRows: snapshot.sourceRows,
    }
    cache[Number(includeDone)] = { entries: snapshot.entries, providers, holders, runs, eligible, view }
    return view
  }
}

function freshView(deps: MobileDeps, includeDone = false) {
  const runs = eligible(deps, includeDone)
  return {
    runs,
    rows: () => runRows(deps.db, deps.home, deps.sources, { placementOnly: true }, runs),
    layout: () => boardLayout(deps.db),
    allRows: () => boardRows(deps.db, deps.sources, { placementOnly: true }),
  }
}

// Jobs discovered after automatic completion can still keep the session on Home.
// Both readers recheck the effective mark against the parsed live jobs.
const OPEN_CANDIDATE = `r.done_at IS NULL OR r.done_at < coalesce(r.last_event_at, r.started_at)
      OR EXISTS (SELECT 1 FROM external_sessions es WHERE ${RUN_SESSION_JOIN}
        AND (r.done_at < es.record_activity_at OR (r.managed_result = 'done' AND es.background_job_list IS NOT NULL)))`

function eligible(deps: MobileDeps, includeDone = false) {
  const { db } = deps
  const show = canShow(deps)
  const ids = stmt(db, `SELECT r.id FROM runs r WHERE r.origin='orbit'
    AND r.native_ref IS NOT NULL AND (? OR ${OPEN_CANDIDATE})`).all(Number(includeDone)).map(r => String(r.id))
  if (!ids.length) return []
  const sessions = externalSessionsOfRuns(db, ids)
  return listBoardRuns(db, ids).filter(({ run, doneAt }) =>
    (includeDone || !markHolds(doneAt, runActivity(run))) && show(run, sessions.get(run.id) ?? null))
}

function mobileState(run: Run, waiting: DisplayRun['waitingReason']): MobileState {
  if (waiting === 'failed') return 'failed'
  if (waiting) return 'needsYou'
  if (isActive(run.status)) return 'working'
  return run.status === 'failed' || run.status === 'interrupted' ? 'failed' : 'idle'
}

export function mobileSummary(deps: MobileDeps) {
  return summaryCards(mobileDisplay(deps)().runs).map(({ session, state }) => ({ session, state }))
}

export function summaryCards(runs: DisplayRun[]) {
  return runs.map(entry => ({
    entry, session: cardId(entry.run), state: mobileState(entry.run, entry.waitingReason),
  }))
}

function searchSessions(entries: DisplayRun[]): SearchSession[] {
  return entries.map(({ run, instruction, waitingReason }) => {
    const scratch = isScratchName(basename(run.folder))
    return {
      id: run.id, session: cardId(run), project: digest(scratch ? SCRATCH : run.folder),
      title: excerpt(recordedText(boardRunTitle(run, firstLine(instruction))), 160),
      folder: scratch ? 'Scratch' : excerpt(basename(run.folder), 100),
      state: mobileState(run, waitingReason),
    }
  }).sort((a, b) => a.session < b.session ? -1 : a.session > b.session ? 1 : 0)
}

export type MobileSearchScope = {
  sessions: SearchSession[]
  grant: string
  current: () => boolean
  canRead: (session: string) => boolean
}

function searchScope(
  deps: MobileDeps, display: ReturnType<typeof mobileDisplay>, runs: DisplayRun[], connection: string,
  includeDone: boolean, active: () => boolean,
): MobileSearchScope {
  const revision = deps.controlRevision?.()
  const sessions = searchSessions(runs)
  return {
    sessions,
    grant: digest([connection, revision, includeDone]),
    current: () => active() && !!deps.interactive?.() && deps.controlRevision?.() === revision &&
      (!deps.displayBoard || display(includeDone).runs === runs),
    canRead: session => {
      const run = getRun(deps.db, session.split(':')[0]!)
      const target = run && targetOf(run, true)
      return !!(run && target && cardId(run) === session && selected(deps, target, run, true, includeDone))
    },
  }
}

type CompletionFor = (run: Run, mark: Pick<BoardRun, 'doneAt' | 'doneRevision'>) => SessionCompletion

type PinVersion = readonly [string, number | undefined]

function cardWire(
  row: OutsideRow, run: Run, placement: ReturnType<typeof familyMembers>[number]['placement'],
  { session, rootId, parentTitle, parentRef, differentFolder, label, pinned, priorityRequest, completion, pin }:
  { session: string; rootId?: string; parentTitle?: string; parentRef: string | null; differentFolder: boolean; label?: string;
    pinned: boolean; priorityRequest?: boolean; completion?: SessionCompletion; pin?: { generation: string; pinned: boolean; group?: string } },
) {
  const startedAt = isLive(placement) ? Date.parse(row.step?.startedAt ?? '') : NaN
  return {
    session, parent: rootId, parentTitle, sideSession: parentRef ? true : undefined,
    differentFolder: differentFolder ? true : undefined,
    section: sections[placement.column], pinned, pin, completion,
    provider: row.route ?? row.provider, startedByManagedAgent: row.startedByManagedAgent, priorityRequest,
    unseen: placement.column === 'recent' && placement.unseen ? true : undefined,
    workingSince: Number.isFinite(startedAt) ? startedAt : undefined,
    title: boardLabel(rowTitle(row), 140),
    folder: isScratchName(basename(run.folder)) ? 'Scratch' : boardLabel(basename(run.folder), 80),
    group: label === undefined ? undefined : boardLabel(label, 80),
    detail: row.managedReview ? 'Review on Mac' : placement.reason ? NEEDS_YOU_LABEL[placement.reason] : '',
  }
}

type FormattedCard = { inputs: readonly unknown[]; wire: ReturnType<typeof cardWire> }

// Home flattens desktop groups and pages individual rows. Hold Working places by the
// family the phone displays, even if a different child is now its first working row.
type HomeOrder = { pinnedOnly: boolean; places: Map<string, number>; cards: Map<string, FormattedCard> }

function homeCards(deps: MobileDeps, view: Display, completionFor?: CompletionFor, order?: HomeOrder,
  layout = view.layout(), now = Date.now(), onRows?: (rows: OutsideRow[], outside?: true) => void) {
  const byId = new Map(view.runs.map(entry => [entry.run.id, entry]))
  const rows = view.rows()
  onRows?.(rows)
  const families = boardFamilies(rows, layout, now)
  // Only a grouped side session whose parent is absent on the phone needs
  // desktop placement. A folded row must never change its former group's pin.
  let folded: Set<string> | undefined
  function foldedOnMac(key: string) {
    if (!folded) {
      const rows = view.allRows()
      onRows?.(rows, true)
      folded = new Set(boardFamilies(rows, layout, now).flatMap(family => family.children.map(child => child.row.cardKey)))
    }
    return folded.has(key)
  }
  const lanes = Object.values(sections)
  const pins = new Set(layout.pinned)
  const version: PinVersion | undefined = deps.interactive?.() ? [boardRevision(deps.db), deps.controlRevision?.()] : undefined
  const formatted = new Map<string, FormattedCard>()
  const cards = arrangeBoard(families, layout)
    .flatMap(card => {
      const first = sessionToOpen(card)
      const members = card.kind === 'session' ? [card.family] : card.members
      const groupLabel = card.kind === 'group' ? card.group.label : undefined
      return members.flatMap(family => {
        // Only link to a root that survived mobile eligibility and board placement.
        const { run: root, parentRef } = byId.get(family.row.id)!
        const foldedGroup = !!parentRef && card.kind === 'group' && foldedOnMac(family.row.cardKey)
        const group = foldedGroup ? undefined : groupLabel
        const familyPinned = !foldedGroup && pins.has(card.key)
        const rootId = cardId(root)
        const rootTitle = boardLabel(rowTitle(family.row), 140)
        const members = familyMembers(family)
        const completions = completionFor && members.map(({ row }) => {
          const entry = byId.get(row.id)!
          return { id: entry.run.id, wire: completionFor(entry.run, entry) }
        })
        const [rootCompletion, ...sides] = completions ?? []
        const openSides = sides.filter(member => !member.wire.done)
        const batch = rootCompletion && openSides.length ? {
          generation: digest([rootCompletion.wire.generation, openSides.map(member => member.wire.generation).sort()]),
          sideCount: openSides.length,
        } : undefined
        const sideIds = batch ? openSides.map(member => member.id) : undefined
        // Match HomePage.stacks: only a visible member can lift the family into
        // another lane. A group pin does not include its unpinned side sessions.
        const visible = (member: typeof members[number], i: number) =>
          !order?.pinnedOnly || (i === 0 && familyPinned) || pins.has(childPinKey(member.row.cardKey))
        const familyColumn = order?.pinnedOnly
          ? members.reduce((lane, member, i) => visible(member, i)
            ? Math.min(lane, lanes.indexOf(sections[member.placement.column])) : lane, lanes.length)
          : lanes.indexOf(sections[family.placement.column])
        return members.map((member, i) => ({
          ...member, root, rootId, rootTitle, group, familyPinned, familyColumn,
          completion: i === 0 && rootCompletion && batch ? { ...rootCompletion.wire, family: batch } : completions?.[i]?.wire,
          sideIds: i === 0 ? sideIds : undefined,
          // Preserve desktop priority across mobile pin sorting and pagination.
          priorityRequest: member.placement.column === 'needs_you' ? member.row === (family.waitingOn ?? family.row) : undefined,
        })).filter(visible)
      }).sort((a, b) => Number(b.row === first) - Number(a.row === first))
        .map(({ row, placement, root, rootId, rootTitle, group, familyPinned, familyColumn, priorityRequest, completion, sideIds }) => {
          const { run, parentRef } = byId.get(row.id)!
          const isRoot = run === root
          const parentTitle = isRoot ? undefined : rootTitle
          const label = group ?? parentTitle
          const session = isRoot ? rootId : cardId(run)
          const direct = childPinKey(row.cardKey)
          // A side session can be a top-level row on the phone. Keep its direct pin
          // even when its parent disappears, and honor existing card or group pins.
          const key = !isRoot || pins.has(direct) || (parentRef && group === undefined) ? direct : card.key
          const directlyPinned = pins.has(direct)
          const pinned = familyPinned || directlyPinned
          const pinTarget = pins.has(key)
          const inputs = [row, run, rootId, root.folder, parentRef, parentTitle, label, pinned, priorityRequest, completion?.generation,
            completion?.family?.generation, placement.column, placement.unseen, placement.reason, isLive(placement),
            version?.[0], version?.[1], key, card.key, pinTarget, group]
          let cached = order?.cards.get(session)
          if (!cached || !inputs.every((value, i) => value === cached!.inputs[i])) {
            const pin = version && {
              generation: digest([version, session, key, card.key, isRoot]),
              pinned: pinTarget,
              ...(key === card.key && group !== undefined ? { group } : {}),
            }
            cached = { inputs, wire: cardWire(row, run, placement, {
              session, rootId: isRoot ? undefined : rootId, parentTitle, parentRef, differentFolder: run.folder !== root.folder,
              label, pinned, pin, completion, priorityRequest,
            }) }
          }
          if (order) formatted.set(session, cached)
          const { wire } = cached
          // Idle parents can be on another page than their working children. Hold
          // both lanes, leaving requests in priority order and Previous newest first.
          const band = order && (placement.column === 'working' || placement.column === 'recent')
            ? `${placement.column}:${wire.pinned}:` : undefined
          const spot = band && `${band}${familyColumn}:${rootId}`
          const side = spot && !isRoot ? `${spot}:${session}` : undefined
          const familyPlace = spot ? order?.places.get(spot) ?? -1 : -1
          const previousAt = placement.column === 'previous' ? Date.parse(activityAt(row)) : 0
          // New families tie in fresh order. In an existing family keep the root
          // first, then new side sessions, then the ones that stayed.
          const rowPlace = familyPlace < 0 ? 0 : side ? order?.places.get(side) ?? -1 : -2
          return { key, wire, run, sideIds, spot, side, familyPlace, rowPlace, previousAt }
        })
    })
    .sort((a, b) => lanes.indexOf(a.wire.section) - lanes.indexOf(b.wire.section) ||
      Number(b.wire.pinned) - Number(a.wire.pinned) || a.familyPlace - b.familyPlace || a.rowPlace - b.rowPlace ||
      b.previousAt - a.previousAt || (a.previousAt ? a.wire.session.localeCompare(b.wire.session) : 0))

  // Like steadyOrder on the Mac, arrivals precede stayers within each pin band.
  // Remember only positions, before hashing or slicing the next page.
  if (order) {
    order.cards = formatted
    const { places } = order
    places.clear()
    cards.forEach(({ spot, side }, index) => {
      if (!spot) return
      if (!places.has(spot)) places.set(spot, index)
      if (side) places.set(side, index)
    })
  }
  return cards
}

type HomeEntries = ReturnType<typeof homeCards>
type Card = HomeEntries[number]['wire'] & { tickets?: NonNullable<ReturnType<typeof mobileTickets>[number]>['wire'] }

type PageCard = { wire: HomeEntries[number]['wire']; card: Card; json: string; bytes: number }
type FormattedPage = {
  cards: PageCard[]
  bySession: Map<string, PageCard>
  boardDigest?: string
  blocks: (string | undefined)[]
  prefixes: string[]
}

function pageCards(deps: MobileDeps, entries: HomeEntries, seed: string, prior?: FormattedPage): FormattedPage {
  const badges = mobileTickets(deps.db, entries)
  const cards = entries.map(({ wire }, i) => {
    const tickets = badges[i]?.wire
    const previous = prior?.bySession.get(wire.session)
    if (previous?.wire === wire && previous.card.tickets === tickets) return previous
    const card = { ...wire, tickets }
    const json = JSON.stringify(card)
    return { wire, card, json, bytes: Buffer.byteLength(json) }
  })
  const bySession = new Map(cards.map(card => [card.wire.session, card]))
  const blocks = prior?.blocks.slice(0, Math.ceil(cards.length / BLOCK)) ?? []
  if (prior) {
    for (let i = 0; i < cards.length; i++) {
      if (cards[i] !== prior.cards[i]) blocks[Math.floor(i / BLOCK)] = undefined
    }
    if (cards.length < prior.cards.length && cards.length % BLOCK) blocks[Math.floor(cards.length / BLOCK)] = undefined
  }
  return { cards, bySession, blocks, prefixes: [seed] }
}

// A named edit should not hash every serialized card again. Group fixed ranges
// independently so an early title change leaves all following blocks intact.
const BLOCK = 64
function boardDigest({ cards, blocks }: FormattedPage) {
  for (let i = 0; i < cards.length; i += BLOCK) {
    blocks[i / BLOCK] ??= digest(cards.slice(i, i + BLOCK).map(card => card.json))
  }
  return digest(blocks)
}

// The board digest has already filled the complete blocks. Only serialize
// the partial tail of this prefix, even when its first card just changed.
function prefixAt({ prefixes, cards, blocks }: FormattedPage, end: number) {
  if (end > cards.length) return
  const complete = Math.floor(end / BLOCK)
  return prefixes[end] ??= digest([prefixes[0], blocks.slice(0, complete),
    cards.slice(complete * BLOCK, end).map(card => card.json)])
}

function homeBoard(deps: MobileDeps, display: ReturnType<typeof mobileDisplay>, pinnedOnly: boolean,
  choicesNow: ReturnType<typeof startChoices>, offerProjects: (projects: Project[]) => void) {
  const order: HomeOrder = { pinnedOnly, places: new Map(), cards: new Map() }
  type Snapshot = {
    view: Display
    layout: ReturnType<typeof boardLayout>
    completion?: CompletionFor
    interactive: boolean
    layoutRevision: string
    now: number
    expires: number
    usedOutside: boolean
    entries: HomeEntries
  }
  let snap: Snapshot | undefined
  let formatted: ReturnType<typeof pageCards> | undefined
  let ticketRevision: number | undefined
  let folderList: { runs: DisplayRun[]; saved: string | null; projects: Project[]; items: { id: string; label: string }[] } | undefined
  let grantRevision: number | undefined
  return (raw: Record<string, unknown>, completion?: CompletionFor) => {
    const { offset = 0, prefixLength, prefixDigest } = raw
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return denied
    const view = display(!!completion)
    const layout = view.layout()
    const interactive = !!deps.interactive?.()
    const revision = deps.controlRevision?.()
    const layoutRevision = boardRevision(deps.db)
    const now = Date.now()
    if (grantRevision !== revision) {
      grantRevision = revision
      order.places.clear()
      order.cards.clear()
      snap = undefined
      formatted = undefined
      folderList = undefined
    }
    const previous = snap
    if (!snap || snap.view.runs !== view.runs || (snap.usedOutside && snap.view.sourceRows !== view.sourceRows) ||
        snap.layout !== layout || snap.completion !== completion || snap.interactive !== interactive ||
        snap.layoutRevision !== layoutRevision || now < snap.now || now >= snap.expires) {
      let expires = Infinity
      let usedOutside = false
      const entries = homeCards(deps, view, completion, order, layout, now, (rows, outside) => {
        if (outside) usedOutside = true
        for (const row of rows) {
          expires = Math.min(expires, nextPlacementChange(row, now))
          if (row.jobs?.length && !row.managedReview) {
            expires = Math.min(expires, backgroundSnapshot(row.jobs, row.recordActivityAt, now).expiresAt)
          }
        }
      })
      snap = { view, layout, completion, interactive, layoutRevision, now, expires, usedOutside, entries }
    }
    const links = sessionTicketsRevision(deps.db)
    if (!formatted || snap !== previous || links !== ticketRevision) {
      formatted = pageCards(deps, snap.entries, digest([pinnedOnly, !!completion]), formatted)
      ticketRevision = links
    }
    const { cards } = formatted
    const tracked = raw.trackBoard === true ? formatted : undefined
    if (tracked) tracked.boardDigest ??= boardDigest(tracked)
    const matchedLength = tracked && offset === 0 && typeof prefixLength === 'number' && Number.isSafeInteger(prefixLength) &&
      prefixLength >= 0 && typeof prefixDigest === 'string' && prefixAt(tracked, prefixLength) === prefixDigest
      ? prefixLength : undefined
    const { models, revision: choicesRevision } = choicesNow()
    const saved = getSetting(deps.db, 'composer.folder')
    if (!folderList || folderList.runs !== view.runs || folderList.saved !== saved) {
      const open = view.runs.filter(({ doneAt, run }) => !markHolds(doneAt, runActivity(run)))
      const offered = projects(deps, open.map(({ run }) => run), saved)
      folderList = { runs: view.runs, saved, projects: offered, items: offered.map(({ id, label }) => ({ id, label })) }
    }
    const page = { status: 'ok', ...mobileAttachmentSupport, theme: mobileTheme(deps.db), projects: folderList.items,
      models, revision: choicesRevision, permissions, pinnedOnly, cards: [] as Card[], more: false,
      boardDigest: tracked?.boardDigest, prefixDigest: tracked?.prefixes[0],
      prefixUnchanged: matchedLength === undefined ? undefined : true,
      prefixMore: matchedLength === undefined ? undefined : matchedLength < cards.length }
    // Prefix validators have a fixed wire size. Reserve that size before adding cards.
    let remaining = 64_000 - Buffer.byteLength(JSON.stringify(page))
    if (remaining < 0) return unavailable
    for (let i = offset; i < Math.min(offset + 30, cards.length); i++) {
      const { card, bytes } = cards[i]!
      remaining -= bytes + (page.cards.length ? 1 : 0)
      if (remaining < 0) {
        if (!page.cards.length) return unavailable
        break
      }
      page.cards.push(card)
    }
    const end = offset + page.cards.length
    page.more = end < cards.length
    page.prefixDigest = tracked && prefixAt(tracked, end)
    offerProjects(folderList.projects)
    return page
  }
}

// Compare and write synchronously against the same projection used by Home reads.
function pin(deps: MobileDeps, raw: Record<string, unknown>, includeDone: boolean) {
  if (!deps.interactive?.()) return denied
  const { session, generation, pinned } = raw
  if (typeof session !== 'string' || session.length > 256 ||
      typeof generation !== 'string' || generation.length !== 43 || typeof pinned !== 'boolean' ||
      (raw.includeDone !== undefined && !includeDone) ||
      Object.keys(raw).some(key => !['action', 'session', 'generation', 'pinned', 'includeDone'].includes(key))) return denied
  try {
    const card = homeCards(deps, freshView(deps, includeDone)).find(card => card.wire.session === session)
    if (!card) return unavailable
    if (!card.wire.pin || generation !== card.wire.pin.generation) return { status: 'stale' }
    if (card.wire.pin.pinned !== pinned) {
      setPinned(deps.db, card.key, pinned)
      deps.boardChanged?.()
    }
    return { status: 'ok' }
  } catch {
    return { status: 'failed' }
  }
}

const startKey = (id: string) => 'start:' + id

function startReceipt(deps: MobileDeps, id: string, hash?: string, pending = true) {
  const prior = stmt(deps.db, 'SELECT hash, status, card FROM mobile_starts WHERE id=?').get(id)
  if (!prior) return
  if (hash && hash !== prior.hash) return { status: 'conflict' }
  if (prior.status === 'unknown' && pending && deliveryPending(deps.db, startKey(id))) return { status: 'sending' }
  if (prior.status !== 'accepted') return { status: String(prior.status) }
  return { status: 'accepted', session: String(prior.card) }
}

// Test the offered member by primary key first. If it moved, seek just until
// another eligible run in this exact folder is found. No board rows are built.
function projectMember(deps: MobileDeps, folder: string, witness: string | undefined, created?: string) {
  const { db } = deps
  const eligibleMember = (id: string) => {
    const run = getRun(db, id)
    const target = run && run.folder === folder && targetOf(run, true)
    return !!target && !!selected(deps, target, run, true)
  }
  if (witness && witness !== created && eligibleMember(witness)) return witness
  const visible = visibleProviders(deps)
  if (!visible.length) return
  const candidates = stmt(db, `SELECT r.id FROM runs r WHERE r.folder = ? AND r.id IS NOT ? AND r.id IS NOT ?
    AND r.origin = 'orbit' AND r.native_ref <> '' AND r.provider IN (SELECT value FROM json_each(?))
    AND coalesce(r.permission_profile, 'auto') = 'auto' AND r.stopping_at IS NULL AND r.stop_shortfall IS NULL
    AND (${OPEN_CANDIDATE})`)
  for (const { id } of candidates.iterate(folder, witness ?? null, created ?? null, JSON.stringify(visible))) {
    if (typeof id === 'string' && eligibleMember(id)) return id
  }
}

function projectDirectory(folder: string) {
  try { return assertFolder(folder) } catch { /* The folder may have moved or become inaccessible. */ }
}

// Reserve before awaiting any provider, then link the receipt and the new
// card in one transaction. A crash mid-launch never creates a second card.
async function start(deps: MobileDeps, raw: Record<string, unknown>, id: string, active: () => boolean,
  choicesNow: ReturnType<typeof startChoices>, offered: ReadonlyMap<string, Project>) {
  const { text, model, project, effort, revision } = raw
  const message = mobileMessage(text, raw.images)
  if (!message || typeof effort !== 'string') return { status: 'invalid' }
  const hash = digest([text, model, project, effort, revision, ...attachmentHashInput(message.images)])
  const prior = startReceipt(deps, id, hash, raw.pendingReceipt === true)
  if (prior) return prior
  const currentChoices = choicesNow()
  const option = currentChoices.options.find(o => o.wire.id === model)
  const place = project === scratchProject.id ? scratchProject : typeof project === 'string' ? offered.get(project) : undefined
  if (!place || !option || currentChoices.revision !== revision ||
      (option.wire.effort !== effort && !option.wire.efforts.includes(effort))) return { status: 'stale' }
  const { db } = deps
  const key = startKey(id)
  if (!deliveryRoom(db, key, key)) return { status: 'failed' }
  const grant = deps.controlRevision?.()
  const named = place.folder !== SCRATCH
  const directory = named ? projectDirectory(place.folder) : undefined
  let member = place.witness
  let refused = false
  let created: Run | undefined
  let dispatched = false
  const projectCurrent = () => !named || (!!directory && projectDirectory(place.folder) === directory &&
    !!(member = projectMember(deps, place.folder, member, created?.id)))
  const runCurrent = () => {
    if (!created) return true
    const run = getRun(db, created.id)
    return !!run && (run.status === 'starting' || run.status === 'running') && !run.stopping && !run.stopUnfinished &&
      run.folder === created.folder && run.model === created.model && run.effort === created.effort &&
      run.fast === created.fast && run.permissionProfile === 'auto' && !run.extraFolders.length && !run.extraFoldersError
  }
  if (named && (!directory || !(member = projectMember(deps, place.folder, member)))) return { status: 'stale' }
  stmt(db, "INSERT INTO mobile_starts(id,hash,status) VALUES(?,?,'unknown')").run(id, hash)
  return withDeliveryReceipt(db, key, key, raw.pendingReceipt, active, async lease => {
    const current = () => active() && !lease.signal.aborted
    const guard: DeliveryGuard = dispatch => {
      if ((dispatch && dispatched) || !current() || deps.controlRevision?.() !== grant || choicesNow().revision !== revision ||
          !runCurrent() || !projectCurrent()) {
        refused = true
        throw new Error('Mobile access changed')
      }
      if (dispatch) {
        dispatched = true
        lease.dispatched()
      }
    }
    guard.startSignal = lease.signal
    try {
      const run = await oneDiscoveryPerAction(() => startSession(deps, {
        provider: option.provider, model: option.model, fast: option.fast, effort: effort && effort !== 'Default' ? effort : null,
        folder: place.folder, permissionProfile: 'auto', ...message,
      }, undefined, run => {
        created = run
        guard()
        stmt(db, 'UPDATE mobile_starts SET run_id=? WHERE id=?').run(run.id, id)
      }, undefined, guard))
      if (!current()) return denied
      if (!run.nativeRef || !dispatched) return { status: 'unknown' }
      const session = cardId(run)
      stmt(db, "UPDATE mobile_starts SET status='accepted',card=? WHERE id=?").run(session, id)
      return { status: 'accepted', session }
    } catch {
      if (!current()) return denied
      if (dispatched || (created && !refused && raw.pendingReceipt !== true)) return { status: 'unknown' }
      stmt(db, "UPDATE mobile_starts SET status='failed' WHERE id=?").run(id)
      return { status: 'failed' }
    }
  })
}

function workStartScope(deps: MobileDeps, choicesNow: ReturnType<typeof startChoices>) {
  const { options } = choicesNow()
  let byFolder: Map<string, Run[]> | undefined
  return {
    model: (provider: string, model: string) => options.find(option => option.provider === provider && option.model === model)?.wire.label,
    projectRuns(folder: string) {
      if (!byFolder) {
        byFolder = new Map()
        const runs = eligible(deps).map(({ run }) => run)
        for (const project of projects(deps, runs)) {
          if (project.folder === SCRATCH) continue
          try {
            const canonical = realpathSync(project.folder)
            const matching = runs.filter(run => run.folder === project.folder)
            byFolder.set(canonical, [...(byFolder.get(canonical) ?? []), ...matching])
          } catch {
            // The previously listed folder is no longer reachable.
          }
        }
      }
      return byFolder.get(folder) ?? []
    },
  }
}

const completionSession = /^[^:\s]{1,80}:[A-Za-z0-9_-]{43}$/

function completionAction(
  deps: MobileDeps, raw: Record<string, unknown>, completionFor: CompletionFor, save: NonNullable<MobileDeps['saveSessionDone']>,
) {
  const { session, generation, completionChoice } = raw
  if (typeof session !== 'string' || !completionSession.test(session) ||
      typeof generation !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(generation) ||
      (completionChoice !== 'mark' && completionChoice !== 'reopen' && completionChoice !== 'family') ||
      Object.keys(raw).some(key => !['action', 'session', 'generation', 'completionChoice'].includes(key))) return denied
  const run = getRun(deps.db, session.split(':')[0]!)
  const target = run && targetOf(run, true)
  if (!run || !target || cardId(run) !== session || !selected(deps, target, run, true, true)) return unavailable
  const mark = runDoneMark(deps.db, run)
  if (!mark) return unavailable
  const completion = completionFor(run, mark)
  const runIds = []
  if (completionChoice === 'family') {
    // Rebuild the exact eligible scope on this explicit write. A changed member rejects the entire batch.
    const card = homeCards(deps, freshView(deps, true), completionFor).find(card => card.wire.session === session)
    if (!card?.sideIds || card.wire.completion?.family?.generation !== generation) return { status: 'stale' }
    if (!completion.done) runIds.push(run.id)
    runIds.push(...card.sideIds)
  } else {
    if (completion.generation !== generation || completion.done !== (completionChoice === 'reopen')) return { status: 'stale' }
    runIds.push(run.id)
  }
  try {
    save(runIds.map(id => ({ type: 'run', id })), completionChoice !== 'reopen')
    return { status: 'ok' }
  } catch {
    return { status: 'failed' }
  }
}

export function mobileHome(deps: MobileDeps, peer: string, active: () => boolean, display = mobileDisplay(deps)) {
  retireInactiveDeliveries(deps.db)
  // The grant's revision changes on consent changes. The connection nonce also fences a previous host or pairing.
  const connection = randomUUID()
  const transcript = transcriptWindow()
  const completionTokens = new WeakMap<Run, { revision?: number; mark: number; done: boolean; wire: SessionCompletion }>()
  const completionFor: CompletionFor = (run, mark) => {
    // A heartbeat alone must not invalidate every loaded page of the board.
    const done = markHolds(mark.doneAt, runActivity(run))
    const revision = deps.controlRevision?.()
    const prior = completionTokens.get(run)
    if (prior && prior.revision === revision && prior.mark === mark.doneRevision && prior.done === done) return prior.wire
    const wire = { generation: digest([connection, revision, cardId(run), mark.doneRevision, done, run.status]), done }
    completionTokens.set(run, { revision, mark: mark.doneRevision, done, wire })
    return wire
  }
  const choicesNow = startChoices(deps)
  let lastOffer: Project[] | undefined
  let offered = new Map<string, Project>()
  const offerProjects = (projects: Project[]) => {
    if (projects === lastOffer) return
    lastOffer = projects
    offered = new Map(projects.map(project => [project.id, project]))
  }
  const all = homeBoard(deps, display, false, choicesNow, offerProjects)
  const pinned = homeBoard(deps, display, true, choicesNow, offerProjects)
  let searchView: { runs: DisplayRun[]; scope: MobileSearchScope; revision?: number } | undefined
  const work = mobileWork(deps, active, cardId, () => workStartScope(deps, choicesNow))
  return async (sender: string, raw: unknown) => {
    if (!active() || sender !== peer || !isRecord(raw)) return denied
    const { action, session, id } = raw
    if (typeof action === 'string' && action.startsWith('work')) return work(raw)
    const save = deps.saveSessionDone && deps.interactive?.() ? deps.saveSessionDone : undefined
    // Older phones have no way to distinguish a completed card or reopen it.
    const completion = save && (raw.includeDone === true || action === 'sessionDoneOptions') ? completionFor : undefined
    if (action === 'pin') return pin(deps, raw, !!completion)
    if (action === 'sessionDone') return save ? completionAction(deps, raw, completionFor, save) : denied
    if (action === 'sessionDoneOptions' &&
        (!completion || typeof session !== 'string' || !completionSession.test(session) || Object.keys(raw).length !== 2)) return denied
    if (action === 'search' || action === 'explore') {
      if (!exploreRequest(raw) || (action === 'search' ? session !== undefined : typeof session !== 'string')) return denied
      if (!deps.interactive?.()) return exploreLocked
      if (!active()) return denied
      let response
      let scope: MobileSearchScope | undefined
      if (action === 'search') {
        const { runs } = display(!!completion)
        const revision = deps.controlRevision?.()
        if (searchView?.runs !== runs || searchView.revision !== revision) {
          searchView = { runs, scope: searchScope(deps, display, runs, connection, !!completion, active), revision }
        }
        scope = searchView.scope
        response = mobileSearch(deps, scope.sessions, raw, scope.grant)
        // A result may have been prepared by a worker before a run lost access.
        if ('explore' in response && typeof response.explore === 'string') {
          const { items = [] } = JSON.parse(response.explore) as { items?: { session?: string }[] }
          const matched = new Set(items.flatMap(({ session }) => session === undefined ? [] : [session]))
          for (const session of matched) if (!scope.canRead(session)) return { status: 'stale' }
        }
      } else {
        const card = session as string
        const run = getRun(deps.db, card.split(':')[0]!)
        const target = run && targetOf(run, true)
        if (!run || !target || cardId(run) !== card || !selected(deps, target, run, true, !!completion)) return unavailable
        const waiting = boardWaitingReason(run, listOpenPendingForRun(deps.db, run.id).map(request => request.kind))
        response = mobileExplore(deps, run, card, mobileState(run, waiting), raw)
      }
      if (!active()) return denied
      if (!deps.interactive?.()) return exploreLocked
      return scope && response.status === 'ok' && !scope.current() ? { status: 'stale' } : response
    }
    if (session === undefined) {
      if (action === 'read') return (raw.pinnedOnly === true ? pinned : all)(raw, completion)
      if (typeof id !== 'string' || !id || id.length > 80) return denied
      if (action === 'start') return start(deps, raw, id, active, choicesNow, offered)
      if (action === 'receipt') return startReceipt(deps, id) ?? { status: 'missing' }
      return denied
    }
    if (typeof session !== 'string') return denied
    if (action === 'receipt') return mobileHomeReceipt(deps.db, session, id)
    const run = getRun(deps.db, session.split(':')[0]!)
    const target = run && targetOf(run, true)
    const wantsCompletion = action === 'read' || action === 'sessionDoneOptions'
    const completionMark = wantsCompletion && completion && run ? runDoneMark(deps.db, run) : undefined
    const threadCompletion = completion && completionMark && run ? completion(run, completionMark) : undefined
    if (!target || !run || cardId(run) !== session || !selected(deps, target, run, true, threadCompletion?.done)) return unavailable
    if (action === 'sessionDoneOptions' && completion && threadCompletion) {
      const card = homeCards(deps, display(true), completion).find(card => card.wire.session === session)
      const offered = card?.wire.completion
      return { status: 'ok', completion: offered?.generation === threadCompletion.generation ? offered : threadCompletion }
    }
    return mobileRun(deps, target, peer, active, session, threadCompletion, transcript)(sender, raw)
  }
}
