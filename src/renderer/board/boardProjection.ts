import { childPinCardKey, compareBoardRows, EMPTY_LAYOUT, groupCardKey, groupIdOf, pinnedOnBoard, sessionCardKey } from '../../shared/board'
import { activityAt, descendsFrom, familiesFromPlacements, familyOf, PREVIOUS_MS, RECENT_MS, rowTitle, sessionPlacement, type PlacedSession, type SessionFamily } from '../../shared/outside'
import type { OrbitLink } from '../../shared/orbitLinks'
import { OUTSIDE_STALE_AFTER_MS } from '../../shared/status'
import type { BoardLayout, OutsideRow } from '../../shared/types'
import { backgroundActivity, backgroundWork } from '../agents/running'
import { sameData } from '../state/shareRows'
import { familyIndex } from './boardFamilies'
import { boardRowIndex, patchOrder } from './boardRows'

type Deadline = { id: string; at: number }
const byDeadline = (a: Deadline, b: Deadline) => a.at - b.at || a.id.localeCompare(b.id)
const byFamily = (a: SessionFamily, b: SessionFamily) => compareBoardRows(a.row, b.row)

function nextPlacementChange(row: OutsideRow, now: number): number {
  if (row.managedReview) return Infinity
  const at = Date.parse(activityAt(row))
  const thresholds = [at + RECENT_MS, at + PREVIOUS_MS]
  if (row.lastTurn === 'in_progress' && row.processRunning === null) thresholds.push(at + OUTSIDE_STALE_AFTER_MS)
  return Math.min(Infinity, ...thresholds.filter(time => time > now))
}

function pinnedCards(layout: BoardLayout) {
  const pins = new Set(layout.pinned)
  const keys = new Set(layout.pinned.map(key => childPinCardKey(key) ?? key))
  if (layout.pinned.some(key => key.startsWith('group:'))) {
    for (const key of Object.keys(layout.groupOf)) {
      const group = groupIdOf(layout, key)
      if (group !== null && pins.has(groupCardKey(group))) keys.add(key)
    }
  }
  return keys
}

/** The window's board, updated by accepted bridge reads and the visible clock. React subscribes to its revision. */
export function createBoardProjection(now: number, visible: boolean) {
  const rows = boardRowIndex()
  const families = familyIndex()
  const background = backgroundWork()
  const reviewIds = new Set<string>()
  let layout = EMPTY_LAYOUT
  let pinned = pinnedOnBoard(layout)
  let pinKeys = pinnedCards(layout)
  let deadlines: Deadline[] = []
  const deadlineOf = new Map<string, Deadline>()
  let revision = 0
  let nameRevision = 0
  let retainedCache: { id: string; pins: string[]; examined: Set<string>; family: SessionFamily | null } | undefined
  const listeners = new Set<() => void>()

  const publish = () => {
    revision++
    for (const listener of listeners) listener()
  }

  function refresh(at: number, changed: Set<string>) {
    // A backward clock adjustment can bring a previously expired placement or job back.
    if (at < now) for (const id of rows.byId.keys()) changed.add(id)
    now = at
    for (const deadline of deadlines) {
      if (deadline.at > now) break
      changed.add(deadline.id)
    }

    const placements = new Map<string, PlacedSession | null>()
    const removed = new Set<Deadline>()
    const added: Deadline[] = []
    for (const id of changed) {
      if (retainedCache?.examined.has(id)) retainedCache = undefined
      const row = rows.byId.get(id)
      const work = row && backgroundActivity(row, now)
      background.update(id, work)
      const placement = row && sessionPlacement(row, now, pinned(row), work?.jobs)
      placements.set(id, row && placement ? { row, placement } : null)
      const nextAt = row && work ? Math.min(work.expiresAt, nextPlacementChange(row, now)) : Infinity
      const previous = deadlineOf.get(id)
      if (previous?.at === nextAt) continue
      if (previous) {
        removed.add(previous)
        deadlineOf.delete(id)
      }
      if (Number.isFinite(nextAt)) {
        const next = { id, at: nextAt }
        added.push(next)
        deadlineOf.set(id, next)
      }
    }
    deadlines = patchOrder(deadlines, removed, added, byDeadline)
    families.update(placements)
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    revision: () => revision,
    get now() { return now },
    get visible() { return visible },
    get nameRevision() { return nameRevision },
    get layout() { return layout },
    get rows() { return rows.rows },
    get families() { return families.families },
    byRun: rows.byRun,
    row: (id: string) => rows.byId.get(id),
    familyOf: families.familyOf,
    get managedCount() { return families.managedCount },
    get managedRevision() { return families.managedRevision },
    managed: families.managed,
    background: background as Pick<typeof background, 'count' | 'revision' | 'has' | 'details'>,
    source: rows.source,
    sourceOutside: rows.sourceOutside,
    byCard: rows.byCard,
    sourceRun: rows.sourceRun,
    sessionName(link: OrbitLink) {
      const row = rows.byCard.get(sessionCardKey(link.provider, link.ref))
      return row ? rowTitle(row).trim() : null
    },
    familiesForPins() {
      const result = new Set<SessionFamily>()
      for (const key of pinKeys) {
        const row = rows.byCard.get(key)
        const family = row && families.familyOf(row.id)
        if (family) result.add(family)
      }
      return [...result].sort(byFamily)
    },
    retainedFamily(id: string, retained: string[]) {
      if (retainedCache?.id === id && sameData(retainedCache.pins, retained)) return retainedCache.family
      const retain = pinnedOnBoard({ ...layout, pinned: [...layout.pinned, ...retained] })
      const connected: PlacedSession[] = []
      const ids = new Set([id])
      for (const memberId of ids) {
        const row = rows.byId.get(memberId)
        if (!row) continue
        const placement = !pinned(row) && retain(row)
          ? sessionPlacement(row, now, true)
          : families.placementOf(memberId)?.placement
        if (!placement) continue
        connected.push({ row, placement })
        if (row.parentId) ids.add(row.parentId)
        for (const child of rows.childrenOf(memberId) ?? []) ids.add(child.id)
      }
      connected.sort((a, b) => compareBoardRows(a.row, b.row))
      const family = familyOf(familiesFromPlacements(new Map(connected.map(member => [member.row.id, member]))), id)
      retainedCache = { id, pins: retained, examined: ids, family }
      return family
    },
    reviewsUnder(id: string) {
      const found: OutsideRow[] = []
      for (const review of reviewIds) {
        const row = rows.byId.get(review)
        if (row && review !== id && descendsFrom(row, id, rows.byId)) found.push(row)
      }
      return found.sort(compareBoardRows)
    },
    updateRows(kind: OutsideRow['kind'], next: OutsideRow[], ids: ReadonlySet<string> | undefined, at: number) {
      const previous = rows.source(kind)
      const changes = rows.update(kind, next, ids)
      if (previous === rows.source(kind)) return
      const changed = new Set<string>()
      for (const { before, after } of changes) {
        if (before) changed.add(before.id)
        if (after) {
          changed.add(after.id)
          // A newly attached child may extend a cached family even though the old walk could not see it.
          if (after.parentId && retainedCache?.examined.has(after.parentId)) retainedCache = undefined
        }
      }
      if (changes.some(({ before, after }) =>
        (before ? rowTitle(before).trim() : null) !== (after ? rowTitle(after).trim() : null))) nameRevision++
      for (const id of changed) {
        if (rows.byId.get(id)?.managedReview) reviewIds.add(id)
        else reviewIds.delete(id)
      }
      if (changed.size) refresh(at, changed)
      publish()
    },
    updateLayout(next: BoardLayout, at: number) {
      if (sameData(layout, next)) return
      const nextPinned = pinnedOnBoard(next)
      const nextKeys = pinnedCards(next)
      const changed = new Set<string>()
      for (const key of new Set([...pinKeys, ...nextKeys])) {
        const row = rows.byCard.get(key)
        if (row && pinned(row) !== nextPinned(row)) changed.add(row.id)
      }
      retainedCache = undefined
      layout = next
      pinned = nextPinned
      pinKeys = nextKeys
      refresh(at, changed)
      publish()
    },
    clock(at: number, shown: boolean) {
      if (visible === shown && (!shown || now === at)) return
      visible = shown
      if (!shown) return
      refresh(at, new Set())
      publish()
    },
  }
}
