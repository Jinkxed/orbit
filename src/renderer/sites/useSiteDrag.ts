import { NEW_SITE_GROUP_LABEL, type SiteGroup } from '../../shared/siteGroups'
import type { OrbitBridge } from '../../shared/types'
import { useGroupDrag } from '../grouping/useGroupDrag'

export interface SiteDragActions extends Pick<OrbitBridge['sites'], 'group' | 'join' | 'leave'> {
  groupOf(key: string): string | null
  /** Runs a drop's action, showing its error (useAction's run). */
  run(work: () => Promise<unknown>): Promise<unknown>
  /** A drop made this group: its name opens for editing. */
  onGrouped(group: SiteGroup): void
}

/** The type a site's drag carries; a drag without it (a session card, a file from Finder) is never a site's. */
export const SITE_DRAG_TYPE = 'application/x-orbit-site'

export function useSiteDrag({ groupOf, group, join, leave, run, onGrouped }: SiteDragActions) {
  return useGroupDrag<string>({
    type: SITE_DRAG_TYPE, run, groupOf, key: key => key,
    pair: async (a, b) => onGrouped(await group([a, b], NEW_SITE_GROUP_LABEL)),
    move: (key, id) => id === null ? leave(key) : join(key, id),
  })
}
