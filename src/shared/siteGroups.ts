/**
 * Chad's own groups of sites on the Sites tab, made by dragging one site onto another as Home groups session cards
 * (board.ts). A group holds sites by a key that outlives a change of address or CLI (a source's Site.key; a collection
 * site's siteGroupKey), from any source or collection; a site is in at most one group. Labels follow board groups' rules (checkGroupLabel, fitGroupLabel).
 */

import type { CollectionSite, SiteCollection } from './siteCollections'
import type { SiteList } from './sites'
import type { Provider } from './types'

export interface SiteGroup {
  id: string
  label: string
}

/** Chad's live groups in the order he made them, and which live group each grouped site's key is in. */
export interface SiteLayout {
  groups: SiteGroup[]
  groupOf: Record<string, string>
  /** Stable site keys in pin order. Omitted when there are no pins. */
  pinned?: string[]
}

export interface SitePin {
  pinKey: string
  /** The current key for sites.open, which can change when a collection switches CLI. */
  key: string
  title: string
  url: string
}

/** Include the installation even when it is the only one today. A second install may publish the same ID.
 * The same named installation can move between CLIs. JSON keeps opaque IDs distinct and on one line. */
export function collectionPinKey(collection: SiteCollection, site: CollectionSite): string {
  const installation = collection.key.replace(/^mcp:(claude|codex):/, '')
  return JSON.stringify([collection.serverIdentity ?? collection.identity, installation, site.id])
    .replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
}

/** Index once per listing. Opening the menu or changing pins then visits just the saved keys. */
export function sitePinIndex({ sites, collections }: SiteList) {
  const byKey = new Map<string, { site: { key: string; title: string; url: string | null }; provider: Provider }>()
  for (const site of sites) byKey.set(site.key, { site, provider: site.provider })
  for (const collection of collections) {
    for (const site of collection.sites) byKey.set(collectionPinKey(collection, site), { site, provider: collection.via })
  }
  return (keys: Iterable<string>, host: Provider | null = null): SitePin[] => {
    const pins: SitePin[] = []
    for (const pinKey of keys) {
      const row = byKey.get(pinKey)
      if (!row || (host !== null && row.provider !== host)) continue
      const { key, title, url } = row.site
      if (url) pins.push({ pinKey, key, title, url })
    }
    return pins
  }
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
