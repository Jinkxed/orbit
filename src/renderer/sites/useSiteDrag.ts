import { NEW_SITE_GROUP_LABEL, type SiteGroup } from '../../shared/siteGroups'
import type { OrbitBridge } from '../../shared/types'
import { useDragDrop } from '../state/useDragDrop'

/** The site being dragged: its key and the group it is in (null when none). */
interface Dragged {
  key: string
  groupId: string | null
}

/** Where a site can be dropped: on a site in no group, on a group, or on any other section of the page (out of its group). */
export type SiteDropTarget = { kind: 'site'; key: string } | { kind: 'group'; groupId: string } | { kind: 'section'; id: string }

export interface SiteDragActions extends Pick<OrbitBridge['sites'], 'group' | 'join' | 'leave'> {
  /** Runs a drop's action, showing its error (useAction's run). */
  run(work: () => Promise<unknown>): Promise<unknown>
  /** A drop made this group: its name opens for editing. */
  onGrouped(group: SiteGroup): void
}

/** The type a site's drag carries; a drag without it (a session card, a file from Finder) is never a site's. */
export const SITE_DRAG_TYPE = 'application/x-orbit-site'

const targetId = (t: SiteDropTarget): string => (t.kind === 'site' ? `site:${t.key}` : t.kind === 'group' ? `group:${t.groupId}` : `section:${t.id}`)

/**
 * Dragging sites to group them (useDragDrop), as Home groups session cards (useCardDrag): dropping a site on another
 * site in no group makes a group of the two, on a group puts it in that group, on any other section takes it out of its
 * group. A drop that would change nothing (a site on itself, on its own group, or a site in no group on a section) is
 * refused, so its target never lights up and the event passes to the target around it.
 */
export function useSiteDrag({ group, join, leave, run, onGrouped }: SiteDragActions) {
  const { source, target } = useDragDrop<Dragged, SiteDropTarget>({
    type: SITE_DRAG_TYPE,
    targetId,
    run,
    actionFor: (item, t) => {
      if (t.kind === 'site') return item.key === t.key ? null : async () => onGrouped(await group([item.key, t.key], NEW_SITE_GROUP_LABEL))
      if (t.kind === 'group') return item.groupId === t.groupId ? null : () => join(item.key, t.groupId)
      return item.groupId === null ? null : () => leave(item.key)
    },
  })
  return {
    /** Makes a site's row draggable. */
    source: (key: string, groupId: string | null) => source({ key, groupId }, key),
    target,
  }
}
