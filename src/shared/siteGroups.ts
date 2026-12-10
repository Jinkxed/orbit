/**
 * Chad's own groups of sites on the Sites tab, made by dragging one site onto another as Home groups session cards
 * (board.ts). A group holds sites by a key that outlives a change of address or CLI (a source's Site.key; a collection
 * site's siteGroupKey), from any source or collection; a site is in at most one group. Labels follow board groups' rules (checkGroupLabel, fitGroupLabel).
 */

export interface SiteGroup {
  id: string
  label: string
}

/** Chad's live groups in the order he made them, and which live group each grouped site's key is in. */
export interface SiteLayout {
  groups: SiteGroup[]
  groupOf: Record<string, string>
}

/** Sites with no groups. */
export const EMPTY_SITE_LAYOUT: SiteLayout = { groups: [], groupOf: {} }

/** A new group's label, open for Chad to type over. */
export const NEW_SITE_GROUP_LABEL = 'New group'

/** The most sites a group holds. */
export const SITE_GROUP_MAX = 200

/** The longest site key main takes. */
export const SITE_KEY_MAX = 1024

/** A site key as main takes it: a nonempty string of at most SITE_KEY_MAX characters on one line. */
export const isSiteKey = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= SITE_KEY_MAX && !/[\n\r\u2028\u2029]/.test(v)
