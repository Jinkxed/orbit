import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename } from 'node:path'
import { arrangeBoard, boardFamilies, childPinKey, sessionToOpen } from '../../shared/board'
import { isRecord } from '../../shared/guards'
import { defaultEffort, effortsFor, listedModels, visibleChoice } from '../../shared/models'
import { activityAt, familyMembers, isLive, markHolds, rowTitle } from '../../shared/outside'
import { isActive, NEEDS_YOU_LABEL, runWaitingReason } from '../../shared/status'
import { isScratchName, SCRATCH } from '../../shared/thread'
import { CLI_PROVIDERS, type Provider, type Run } from '../../shared/types'
import { boardRows, boardRunTitle, firstLine, runActivity, runRows } from '../outside/file'
import { heldOnBoard, startSession } from '../sessions'
import { boardLayout, boardRevision, setPinned } from '../store/board'
import { stmt } from '../store/db'
import { externalSessionsOfRuns, RUN_SESSION_JOIN, type ExternalSession } from '../store/external'
import { getRun, listBoardRuns, listOpenPendingForRun, runDoneMark, type BoardRun } from '../store/runs'
import { getSetting } from '../store/settings'
import { exploreLocked, exploreRequest, mobileExplore, mobileSearch, type MobileState } from './explore'
import { excerpt, recordedText } from './exploreArtifacts'
import { attachmentHashInput, mobileAttachmentSupport, mobileMessage } from './message'
import { mobileModelVisibility } from './controls'
import { mobileTheme } from './theme'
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
function cardId(run: Run) {
  return run.id + ':' + digest([run.provider, run.nativeRef, run.folder])
}

// A truncated label must still decode as a Swift string.
function boardLabel(text: string, limit: number) {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
}

function choices(deps: MobileDeps) {
  const saved = deps.startingChoice?.()
  const available = (provider: Provider) => deps.providerShown?.(provider) !== false
  const shown = mobileModelVisibility(deps, saved)
  const preferred = saved && visibleChoice(saved, shown, available)
  const options = CLI_PROVIDERS.flatMap(provider => {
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

function projects(deps: MobileDeps, runs: Run[]) {
  const folders = new Set<string>()
  for (const run of runs) if (!isScratchName(basename(run.folder))) folders.add(run.folder)
  const saved = getSetting(deps.db, 'composer.folder')
  const list = [...folders, SCRATCH].sort((a, b) => Number(b === saved) - Number(a === saved))
  const recent = list.slice(0, 16)
  if (!recent.includes(SCRATCH)) recent.push(SCRATCH)
  return recent.map(folder => ({
    folder, id: digest(folder), label: folder === SCRATCH ? 'Scratch' : folder.replace(deps.home + '/', '~/'),
  }))
}

function canShow(deps: MobileDeps) {
  const visible = new Set<Provider>(CLI_PROVIDERS.filter(provider => deps.providerShown?.(provider) !== false))
  return (run: Run, own: ExternalSession | null) =>
    targetOf(run, true) && visible.has(run.provider) && !heldOnBoard(deps, run, own)
}

// Recheck provider visibility and live ownership on every display read, before grouping or counting.
// Actions (including pin generations and project selection) always go through eligible below.
function display(deps: MobileDeps, includeDone = false) {
  const board = deps.displayBoard
  if (!board) return freshView(deps, includeDone)
  const snapshot = board.home(includeDone)
  const show = canShow(deps)
  const runs = snapshot.entries.filter(({ run, own }) => show(run, own))
  return { runs, rows: () => runs.map(entry => entry.row), layout: board.layout, allRows: snapshot.allRows }
}

function freshView(deps: MobileDeps, includeDone = false) {
  const runs = eligible(deps, undefined, includeDone)
  return {
    runs,
    rows: () => runRows(deps.db, deps.home, deps.sources, { placementOnly: true }, runs),
    layout: () => boardLayout(deps.db),
    allRows: () => boardRows(deps.db, deps.sources, { placementOnly: true }),
  }
}

function eligible(deps: MobileDeps, folder?: string, includeDone = false) {
  const { db } = deps
  const show = canShow(deps)
  const ids = stmt(db, `SELECT r.id FROM runs r WHERE r.origin='orbit'
    AND r.native_ref IS NOT NULL AND (? OR r.done_at IS NULL OR r.done_at < coalesce(r.last_event_at, r.started_at)
      OR r.done_at < (SELECT es.record_activity_at FROM external_sessions es WHERE ${RUN_SESSION_JOIN}))
    AND (? IS NULL OR r.folder=?)`).all(Number(includeDone), folder ?? null, folder ?? null).map(r => String(r.id))
  if (!ids.length) return []
  const sessions = externalSessionsOfRuns(db, ids)
  return listBoardRuns(db, ids).filter(({ run }) => show(run, sessions.get(run.id) ?? null))
}

function mobileState(run: Run, waiting: boolean): MobileState {
  if (waiting) return 'needsYou'
  if (isActive(run.status)) return 'working'
  return run.status === 'failed' || run.status === 'interrupted' ? 'failed' : 'idle'
}

export function mobileSummary(deps: MobileDeps) {
  return display(deps).runs.map(({ run, waitingReason }) => ({
    session: cardId(run), state: mobileState(run, !!waitingReason),
  }))
}

// A provider start or a new send begins a turn. Taking the first end in
// that turn keeps duplicate end events from changing its identity or time.
export function mobileSummaryEvent({ db }: MobileDeps, session: string, state: MobileState) {
  // A working snapshot establishes visibility only. It never generates an alert.
  if (state === 'working') return { identity: null }
  const runId = session.split(':')[0]!
  const turn = stmt(db, `SELECT coalesce((
      SELECT max(seq) FROM events WHERE run_id = ?1 AND type = 'message' AND seq > started
        AND json_extract(payload, '$.role') = 'user'
        AND json_extract(payload, '$.historical') IS NULL AND json_extract(payload, '$.steer') IS NULL
    ), started) AS seq FROM (
      SELECT coalesce(max(seq), 0) AS started FROM events WHERE run_id = ?1 AND type = 'turn.started'
    )`).get(runId)?.seq
  if (state === 'needsYou') {
    const open = stmt(db, `SELECT id, created_at FROM pending_requests WHERE run_id = ? AND state = 'open'
      ORDER BY created_at DESC, rowid DESC`).all(runId)
    return { identity: [turn, open[0]], open: open.map(row => JSON.stringify([turn, row.id, row.created_at])) }
  }

  const failure = state === 'failed' ? stmt(db, 'SELECT status, ended_at FROM runs WHERE id = ?').get(runId) : undefined
  if (failure?.status === 'interrupted') return { identity: [turn, 'interrupted'] }

  const end = stmt(db, `SELECT seq, coalesce(
      CAST(round(unixepoch(json_extract(payload, '$.completedAt'), 'subsec') * 1000) AS INTEGER),
      CASE WHEN json_extract(payload, '$.replayed') IS NULL THEN at END
    ) AS at FROM events WHERE run_id = ? AND type = ? AND seq > ? ORDER BY seq LIMIT 1`)
    .get(runId, state === 'idle' ? 'turn.completed' : 'run.failed', turn ?? 0)
  // A launch or delivery can fail directly in Orbit. Use its recorded failure
  // time only if there was no provider end. A replay with unknown time stays unknown.
  const at = end ? end.at : failure?.ended_at
  return { identity: [turn, end?.seq ?? failure?.ended_at], at: typeof at === 'number' ? at : undefined }
}

function searchSessions(entries: BoardRun[]) {
  return entries.map(({ run, instruction, waitingReason }) => {
    const scratch = isScratchName(basename(run.folder))
    return {
      id: run.id, session: cardId(run), project: digest(scratch ? SCRATCH : run.folder),
      title: excerpt(recordedText(boardRunTitle(run, firstLine(instruction))), 160),
      folder: scratch ? 'Scratch' : excerpt(basename(run.folder), 100),
      state: mobileState(run, !!waitingReason),
    }
  })
}

type CompletionFor = (run: Run, mark: Pick<BoardRun, 'doneAt' | 'doneRevision'>) => SessionCompletion

// Home flattens desktop groups and pages individual rows. Hold Working places by the
// family the phone displays, even if a different child is now its first working row.
type HomeOrder = { pinnedOnly: boolean; places: Map<string, number> }

function homeCards(deps: MobileDeps, view: ReturnType<typeof display>, completionFor?: CompletionFor, order?: HomeOrder) {
  const byId = new Map(view.runs.map(entry => [entry.run.id, entry]))
  const layout = view.layout()
  const rows = view.rows()
  const now = Date.now()
  const families = boardFamilies(rows, layout, now)
  // Only a grouped side session whose parent is absent on the phone needs
  // desktop placement. A folded row must never change its former group's pin.
  let folded: Set<string> | undefined
  function foldedOnMac(key: string) {
    folded ??= new Set(boardFamilies(view.allRows(), layout, now)
      .flatMap(family => family.children.map(child => child.row.cardKey)))
    return folded.has(key)
  }
  const lanes = Object.values(sections)
  const pins = new Set(layout.pinned)
  const version = deps.interactive?.() ? [boardRevision(deps.db), deps.controlRevision?.()] : undefined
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
          const pin = version && {
            generation: digest([version, session, key, card.key, isRoot]),
            pinned: pins.has(key),
            ...(key === card.key && group !== undefined ? { group } : {}),
          }
          const startedAt = isLive(placement) ? Date.parse(row.step?.startedAt ?? '') : NaN
          const wire = {
            session, parent: isRoot ? undefined : rootId,
            parentTitle, sideSession: parentRef ? true : undefined,
            differentFolder: run.folder !== root.folder ? true : undefined,
            section: sections[placement.column], pinned: familyPinned || pins.has(direct), pin, completion,
            provider: row.route ?? row.provider, startedByManagedAgent: row.startedByManagedAgent, priorityRequest,
            unseen: placement.column === 'recent' && placement.unseen ? true : undefined,
            workingSince: Number.isFinite(startedAt) ? startedAt : undefined,
            title: isRoot ? rootTitle : boardLabel(rowTitle(row), 140),
            folder: isScratchName(basename(run.folder)) ? 'Scratch' : boardLabel(basename(run.folder), 80),
            group: label === undefined ? undefined : boardLabel(label, 80),
            detail: row.managedReview ? 'Review on Mac' : placement.reason ? NEEDS_YOU_LABEL[placement.reason] : '',
          }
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

function board(deps: MobileDeps, order: HomeOrder, offset: unknown = 0, trackBoard = false, completionFor?: CompletionFor) {
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return denied
  const view = display(deps, !!completionFor)
  const entries = homeCards(deps, view, completionFor, order)
  const tickets = mobileTickets(deps.db, entries)
  const boardDigest = trackBoard ? digest(entries.map(({ wire }, i) => [wire, tickets[i]?.digest])) : undefined
  const cards = entries.slice(offset, offset + 30).map(({ wire }, i) => ({ ...wire, tickets: tickets[offset + i]?.wire }))
  const { models, revision } = choices(deps)
  const open = view.runs.filter(({ doneAt, run }) => !markHolds(doneAt, runActivity(run)))
  const available = projects(deps, open.map(({ run }) => run)).map(({ id, label }) => ({ id, label }))
  const page = { status: 'ok', ...mobileAttachmentSupport, theme: mobileTheme(deps.db), projects: available, models, revision,
    permissions, pinnedOnly: order.pinnedOnly, cards: [] as typeof cards, more: false, boardDigest }
  // Account for the empty array once, then each card and its separating comma.
  let remaining = 64_000 - Buffer.byteLength(JSON.stringify(page))
  if (remaining < 0) return unavailable
  for (const card of cards) {
    remaining -= Buffer.byteLength(JSON.stringify(card)) + (page.cards.length ? 1 : 0)
    if (remaining < 0) {
      if (!page.cards.length) return unavailable
      break
    }
    page.cards.push(card)
  }
  page.more = offset + page.cards.length < entries.length
  return page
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

function startReceipt(deps: MobileDeps, id: string, hash?: string) {
  const prior = stmt(deps.db, 'SELECT hash, status, card FROM mobile_starts WHERE id=?').get(id)
  if (!prior) return
  if (hash && hash !== prior.hash) return { status: 'conflict' }
  if (prior.status !== 'accepted') return { status: String(prior.status) }
  return { status: 'accepted', session: String(prior.card) }
}

// Reserve before awaiting any provider, then link the receipt and the new
// card in one transaction. A crash mid-launch never creates a second card.
async function start(deps: MobileDeps, raw: Record<string, unknown>, id: string, active: () => boolean) {
  const { text, model, project, effort, revision } = raw
  const message = mobileMessage(text, raw.images)
  if (!message || typeof effort !== 'string') return { status: 'invalid' }
  const hash = digest([text, model, project, effort, revision, ...attachmentHashInput(message.images)])
  const prior = startReceipt(deps, id, hash)
  if (prior) return prior
  const choicesNow = choices(deps)
  const option = choicesNow.options.find(o => o.wire.id === model)
  const place = projects(deps, eligible(deps).map(r => r.run)).find(p => p.id === project)
  if (!place || !option || choicesNow.revision !== revision ||
      (option.wire.effort !== effort && !option.wire.efforts.includes(effort))) return { status: 'stale' }
  const { db } = deps
  let refused = false
  let created: string | undefined
  const guard = () => {
    if (!active() || choices(deps).revision !== revision ||
        (place.folder !== SCRATCH && !eligible(deps, place.folder).some(({ run }) => run.id !== created))) {
      refused = true
      throw new Error('Mobile access changed')
    }
  }
  stmt(db, "INSERT INTO mobile_starts(id,hash,status) VALUES(?,?,'unknown')").run(id, hash)
  try {
    const run = await startSession(deps, {
      provider: option.provider, model: option.model, fast: option.fast, effort: effort && effort !== 'Default' ? effort : null,
      folder: place.folder, permissionProfile: 'auto', ...message,
    }, undefined, run => {
      guard()
      stmt(db, 'UPDATE mobile_starts SET run_id=? WHERE id=?').run(run.id, id)
      created = run.id
    }, undefined, guard)
    if (!active()) return denied
    if (!run.nativeRef) return { status: 'unknown' }
    const session = cardId(run)
    stmt(db, "UPDATE mobile_starts SET status='accepted',card=? WHERE id=?").run(session, id)
    return { status: 'accepted', session }
  } catch {
    if (!active()) return denied
    if (created && !refused) return { status: 'unknown' }
    stmt(db, "UPDATE mobile_starts SET status='failed' WHERE id=?").run(id)
    return { status: 'failed' }
  }
}

function workStartScope(deps: MobileDeps) {
  const { options } = choices(deps)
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
  const mark = runDoneMark(deps.db, run.id)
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

export function mobileHome(deps: MobileDeps, peer: string, active: () => boolean) {
  // The grant's revision changes on consent changes. The connection nonce also fences a previous host or pairing.
  const connection = randomUUID()
  const completionFor: CompletionFor = (run, mark) => {
    // A heartbeat alone must not invalidate every loaded page of the board.
    const done = markHolds(mark.doneAt, runActivity(run))
    return {
      generation: digest([connection, deps.controlRevision?.(), cardId(run), mark.doneRevision, done, run.status]),
      done,
    }
  }
  const all: HomeOrder = { pinnedOnly: false, places: new Map() }
  const pinned: HomeOrder = { pinnedOnly: true, places: new Map() }
  const work = mobileWork(deps, active, cardId, () => workStartScope(deps))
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
      if (action === 'search') {
        response = mobileSearch(deps, searchSessions(eligible(deps, undefined, !!completion)), raw)
      } else {
        const card = session as string
        const run = getRun(deps.db, card.split(':')[0]!)
        const target = run && targetOf(run, true)
        if (!run || !target || cardId(run) !== card || !selected(deps, target, run, true, !!completion)) return unavailable
        const waiting = runWaitingReason(run, listOpenPendingForRun(deps.db, run.id).map(request => request.kind))
        response = mobileExplore(deps, run, card, mobileState(run, !!waiting), raw)
      }
      const interactive = deps.interactive?.()
      return !active() ? denied : interactive ? response : exploreLocked
    }
    if (session === undefined) {
      if (action === 'read') return board(deps, raw.pinnedOnly === true ? pinned : all, raw.offset, raw.trackBoard === true, completion)
      if (typeof id !== 'string' || !id || id.length > 80) return denied
      if (action === 'start') return start(deps, raw, id, active)
      if (action === 'receipt') return startReceipt(deps, id) ?? { status: 'missing' }
      return denied
    }
    if (typeof session !== 'string') return denied
    if (action === 'receipt') return mobileHomeReceipt(deps.db, session, id)
    const run = getRun(deps.db, session.split(':')[0]!)
    const target = run && targetOf(run, true)
    const wantsCompletion = action === 'read' || action === 'sessionDoneOptions'
    const completionMark = wantsCompletion && completion && run ? runDoneMark(deps.db, run.id) : undefined
    const threadCompletion = completion && completionMark && run ? completion(run, completionMark) : undefined
    if (!target || !run || cardId(run) !== session || !selected(deps, target, run, true, threadCompletion?.done)) return unavailable
    if (action === 'sessionDoneOptions' && completion && threadCompletion) {
      const card = homeCards(deps, display(deps, true), completion).find(card => card.wire.session === session)
      const offered = card?.wire.completion
      return { status: 'ok', completion: offered?.generation === threadCompletion.generation ? offered : threadCompletion }
    }
    return mobileRun(deps, target, peer, active, session, threadCompletion)(sender, raw)
  }
}
