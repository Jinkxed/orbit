import { compareBoardRows } from '../../shared/board'
import { familiesFromPlacements, type PlacedSession, type SessionFamily } from '../../shared/outside'
import { activeManagedFamily, liveManagedFamily } from '../agents/running'
import { sameData } from '../state/shareRows'
import { indexMember, patchOrder } from './boardRows'

const compare = (a: SessionFamily, b: SessionFamily) => compareBoardRows(a.row, b.row)

/** Only connected placements can affect one another. A missing or aged-out parent ends a connection. */
export function familyIndex() {
  const placed = new Map<string, PlacedSession>()
  const children = new Map<string, Set<string>>()
  const byMember = new Map<string, SessionFamily>()
  const managed = new Map<string, SessionFamily>()
  let managedCount = 0
  let managedRevision = 0
  let families: SessionFamily[] = []

  return {
    get families() { return families },
    get managedCount() { return managedCount },
    get managedRevision() { return managedRevision },
    managed: managed as ReadonlyMap<string, SessionFamily>,
    placementOf: (id: string) => placed.get(id),
    familyOf: (id: string) => byMember.get(id) ?? null,

    update(changes: ReadonlyMap<string, PlacedSession | null>) {
      const seeds = new Set<string>()
      const removed = new Set<SessionFamily>()
      for (const [id, after] of changes) {
        const before = placed.get(id)
        if (!before && !after) continue
        if (before && after && before.row === after.row && sameData(before.placement, after.placement)) continue
        seeds.add(id)
        const previous = byMember.get(id)
        if (previous) removed.add(previous)
        if (before) {
          if (before.row.parentId) {
            seeds.add(before.row.parentId)
            indexMember(children, before.row.parentId, id, false)
          }
          // Removing a placed parent can leave several disconnected families.
          if (!after) for (const child of children.get(id) ?? []) seeds.add(child)
        }
        if (after) {
          placed.set(id, after)
          if (after.row.parentId) indexMember(children, after.row.parentId, id, true)
        } else placed.delete(id)
      }

      if (!seeds.size) return
      const affected = new Map<string, PlacedSession>()
      // Set iteration also visits the placed neighbors added along the way, including cycles.
      for (const id of seeds) {
        const member = placed.get(id)
        if (!member) continue
        affected.set(id, member)
        const family = byMember.get(id)
        if (family) removed.add(family)
        if (member.row.parentId) seeds.add(member.row.parentId)
        for (const child of children.get(id) ?? []) seeds.add(child)
      }

      for (const family of removed) {
        byMember.delete(family.row.id)
        for (const child of family.children) byMember.delete(child.row.id)
        if (managed.delete(family.row.id)) {
          managedRevision++
          if (liveManagedFamily(family)) managedCount--
        }
      }
      const ordered = [...affected].sort(([, a], [, b]) => compareBoardRows(a.row, b.row))
      const rebuilt = ordered.length ? familiesFromPlacements(new Map(ordered)) : []
      for (const family of rebuilt) {
        byMember.set(family.row.id, family)
        for (const child of family.children) byMember.set(child.row.id, family)
        if (!activeManagedFamily(family)) continue
        managed.set(family.row.id, family)
        managedRevision++
        if (liveManagedFamily(family)) managedCount++
      }
      families = patchOrder(families, removed, rebuilt, compare)
    },
  }
}
