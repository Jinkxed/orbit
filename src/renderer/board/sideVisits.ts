import { createContext, useContext, useLayoutEffect, useState } from 'react'
import type { SessionFamily } from '../../shared/outside'
import type { OutsideRow } from '../../shared/types'

export type SideFilter = 'all' | 'needs_you' | 'working' | 'recent'

/** Previous work can unmount a card without leaving the board. Only manual
 * choices need to outlive that card. A subsequent visit still takes priority. */
export class PreviousDisclosures {
  closedGroups = new Set<string>()
  sides = new Map<string, SideFilter>()
}

export const Disclosures = createContext<PreviousDisclosures | null>(null)

type Visit = { order: number; filter?: SideFilter | null }

/** A window's recent thread visits. The thread can appear before its board row, or acquire a new
 * row ID when continued. Match by either ID or card key once Home knows the family. */
export class SideVisits {
  private recent = new Map<string, Visit>()
  private order = 0

  record(id: string, cardKey?: string, parentKey?: string) {
    const visit = { order: ++this.order }
    for (const key of [`id:${id}`, cardKey, parentKey && `family:${parentKey}`]) {
      if (!key) continue
      this.recent.delete(key)
      this.recent.set(key, visit)
      // Up to three keys per visit, bounded like the window's 100-entry navigation history.
      if (this.recent.size > 300) this.recent.delete(this.recent.keys().next().value!)
    }
  }

  private get(row: OutsideRow) {
    const byId = this.recent.get(`id:${row.id}`)
    const byKey = this.recent.get(row.cardKey)
    return byId && byId.order > (byKey?.order ?? 0) ? byId : byKey
  }

  forFamily(parent: OutsideRow, rows: SessionFamily['children']) {
    if (!rows.length || !this.recent.size) return
    // Losing the most recently visited child must not revive a visit to an older sibling.
    const family = this.recent.get(`family:${parent.cardKey}`)
    let newest = this.get(parent)
    let last
    for (const { row } of rows) {
      const visit = this.get(row)
      if (visit && visit.order > (newest?.order ?? 0)) {
        newest = visit
        last = { id: row.id, visit }
      }
    }
    // The family's disclosure choice still applies when the visited child is gone.
    if (family && (!last || family.order > last.visit.order)) return { id: undefined, visit: family }
    return last
  }
}

/** A manual choice wins over the default, even across column moves and trips away from Home. */
export function useSideList(visits: SideVisits | undefined, parent: OutsideRow, rows: SessionFamily['children']) {
  const remembered = useContext(Disclosures)?.sides
  const last = visits?.forFamily(parent, rows)
  const visit = last?.visit
  // A newer visit can become identifiable after the list mounts. An older child's fold belongs to it alone.
  const [selection, select] = useState<{ visit?: Visit; filter: SideFilter | null }>()
  const choice = selection && (!selection.visit || selection.visit === visit) ? selection.filter : visit ? visit.filter : remembered?.get(parent.cardKey)
  const setFilter = (filter: SideFilter | null) => select({ visit, filter })
  useLayoutEffect(() => {
    if (visit && choice !== undefined) visit.filter = choice
    if (remembered && choice !== undefined) {
      if (visit || !choice) remembered.delete(parent.cardKey)
      else remembered.set(parent.cardKey, choice)
    }
  }, [visit, choice, remembered, parent.cardKey])
  const filter: SideFilter | null = choice === undefined ? (last?.id ? 'all' : null) : choice
  return { filter, setFilter, lastId: last?.id }
}
