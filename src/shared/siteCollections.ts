/**
 * Site collections on the Sites page: sites listed by an MCP server the user installed that meets Orbit's site
 * contract (docs/superpowers/specs/2026-12-07-site-mcps-design.md). One collection per contract `list_sites` tool,
 * each its own section. Nothing here, or in the page, knows a vendor.
 */

/** Which agent CLI makes a collection's calls, on its own sign-in. */
export type SiteCli = 'claude' | 'codex'

/** A site as the contract's `Site` gives it, checked (main's contract.ts). */
export interface McpSite {
  /** Stable across a change of address. */
  id: string
  title: string
  /** An https address, or null: the site has none now (open and copy hide). */
  url: string | null
  /** ISO time it last changed. */
  updatedAt: string
  /** The editable part of its address; null when the server gives none (Change address hides). */
  name: string | null
  /** Whether the signed-in caller owns it; null when the server does not say. */
  mine: boolean | null
  /** Its owner's display name, when the server gives one. */
  owner: string | null
}

/** A site in a collection, as the page gets it. */
export interface CollectionSite extends McpSite {
  /** `${collection key}:${id}`: what the page names a site by. */
  key: string
}

/** `${collection identity}:${id}`: the key a collection site's group holds it by, kept when the other CLI takes its collection over. */
export const siteGroupKey = (collection: Pick<SiteCollection, 'identity'>, site: Pick<McpSite, 'id'>): string => `${collection.identity}:${site.id}`

/** The longest title Change title takes (and sends back): a longer one is listed clipped, and not offered for change. */
export const TITLE_EDIT_MAX = 10_000

/** Whether a site's title is whole and short enough for Change title. */
export const titleEditable = (title: string): boolean => title.length <= TITLE_EDIT_MAX

/** Newest change first, then by title: a collection's order. */
export const newestFirst = (a: McpSite, b: McpSite): number => b.updatedAt.localeCompare(a.updatedAt) || a.title.localeCompare(b.title)

/** An agent CLI, installed, that could not be checked for site collections: it may hold some the page can't show. */
export interface CollectionProblem {
  via: SiteCli
  message: string
}

export interface SiteCollection {
  /** `mcp:<cli>:<server>:<prefix>`. */
  key: string
  /**
   * `mcp-server:<the server's own name>:<prefix>`: the same collection whichever CLI reads it (the key names the CLI, so it
   * changes when the other CLI takes the collection over). What a site's group remembers it by (siteGroupKey). Two
   * installations of one server in a CLI each take their key instead, so they never share it.
   */
  identity: string
  /** Server identity before duplicate installations are distinguished for grouping. */
  serverIdentity?: string
  label: string
  /** The CLI whose sign-in makes the calls. */
  via: SiteCli
  /** Newest update first. The last list read, kept when a later read failed (then `error` says why). */
  sites: CollectionSite[]
  /** Why the last read failed, as a sentence; null when it worked. */
  error: string | null
  /** ISO time of the last read that worked; null before one. */
  readAt: string | null
  /** Whether any site says whose it is: the section then has a Mine / Everyone switch. */
  hasMine: boolean
  canChangeTitle: boolean
  canChangeAddress: boolean
  /** Whether changing an address breaks the old link (the dialog then warns and asks for an explicit confirm). */
  addressBreaksLinks: boolean
}

/** A site's address shown on a row: host and path, without the scheme or a trailing slash. */
export function shownAddress(url: string): string {
  try {
    const u = new URL(url)
    return `${u.host}${u.pathname === '/' ? '' : u.pathname}`
  } catch {
    return url
  }
}

/**
 * The new address a name makes, when `url` holds the current `name` exactly once (in its host or path); null otherwise
 * (no live preview).
 */
export function previewAddress(url: string | null, name: string | null, next: string): string | null {
  if (!url || !name || !next) return null
  const at = url.indexOf(name)
  if (at < 0 || url.indexOf(name, at + 1) >= 0) return null
  return url.slice(0, at) + next + url.slice(at + name.length)
}
