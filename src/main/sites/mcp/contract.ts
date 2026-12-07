/**
 * The site contract, version 1 (docs/superpowers/specs/2026-12-07-site-mcps-design.md): which of a server's tools make
 * a site collection, and what their results must hold. Nothing here knows a vendor: a server conforms by its tool
 * names and result shapes alone.
 */
import { msFromIso } from '../../../shared/dates'
import { isRecord } from '../../../shared/guards'
import { type McpSite, newestFirst, TITLE_EDIT_MAX } from '../../../shared/siteCollections'
import { oneLine } from '../../../shared/text'
import { httpUrl } from '../../../shared/urls'
import { type CallTool, type CliTool, ToolCallError } from './types'

const LIST_SITES = 'list_sites'
const UPDATE_SITE_TITLE = 'update_site_title'
const UPDATE_SITE_NAME = 'update_site_name'

/**
 * A title is kept whole up to TITLE_EDIT_MAX (the page clips what it shows): it is what Change title starts from, so a
 * clipped one would save its ellipsis. Longer, it is clipped, and Change title is not offered for it (titleEditable). A name longer than NAME_MAX (in UTF-16 units, as the change route counts) is left out:
 * the site lists, opens and copies, but its address can't be changed from Orbit. An owner is only shown: clipped.
 */
const NAME_MAX = 512

/**
 * The most sites a collection may claim. A list reads until it holds its `total` and every page must add sites, so this
 * also bounds how many pages any server can make Orbit read.
 */
const SITES_MAX = 100_000
const OWNER_MAX = 200
/** The longest site id the contract allows: a site's key (collection key and id) must still name it in Open and changes. */
const ID_MAX = 256

/** One collection a server offers: its list tool, and the change tools with the same prefix. */
export interface Collection {
  /** The part before the contract name (`staff` of `staff_list_sites`); '' for a bare `list_sites`. */
  prefix: string
  /** The list tool's title, when the server gave one: the collection's label. */
  title: string | null
  list: string
  updateTitle: string | null
  updateName: string | null
  /** Whether changing the address breaks the old link: destructiveHint absent or true (MCP's default). */
  nameBreaksLinks: boolean
}

/** A tool's name without a CLI namespace (`mcp__<server>__`), which some CLIs prefix. */
const bare = (name: string): string => (name.startsWith('mcp__') && name.indexOf('__', 5) > 0 ? name.slice(name.indexOf('__', 5) + 2) : name)

/** The prefix `name` carries before `contractName` (`staff` for `staff_list_sites`, '' for `list_sites`), or null. */
export function prefixOf(name: string, contractName: string): string | null {
  const tool = bare(name)
  if (tool === contractName) return ''
  return tool.endsWith(`_${contractName}`) && tool.length > contractName.length + 1 ? tool.slice(0, -contractName.length - 1) : null
}

/** The site collections in a server's tools: one per `list_sites` tool, each with the change tools of its prefix. */
export function collectionsOf(tools: readonly CliTool[]): Collection[] {
  const withPrefix = (contractName: string, prefix: string) => tools.find((t) => prefixOf(t.name, contractName) === prefix) ?? null
  return tools.flatMap((t): Collection[] => {
    const prefix = prefixOf(t.name, LIST_SITES)
    if (prefix === null) return []
    const updateName = withPrefix(UPDATE_SITE_NAME, prefix)
    return [
      {
        prefix,
        title: t.title,
        list: t.name,
        updateTitle: withPrefix(UPDATE_SITE_TITLE, prefix)?.name ?? null,
        updateName: updateName?.name ?? null,
        nameBreaksLinks: updateName?.destructive !== false,
      },
    ]
  })
}

/** A result that breaks the contract: an error for its collection, never an empty list. */
export class ContractError extends Error {}

/** A one-line value whole, when it is at most `max` UTF-16 units long; else null. */
const whole = (v: unknown, max = Infinity): string | null => {
  const line = typeof v === 'string' ? oneLine(v, Infinity) : ''
  return line && line.length <= max ? line : null
}

function httpsUrl(v: unknown): string | null {
  const url = httpUrl(v)
  return url?.protocol === 'https:' ? url.href : null
}

/** A `Site`, or null when it lacks a required field. */
export function toSite(v: unknown): McpSite | null {
  if (!isRecord(v)) return null
  const id = typeof v['id'] === 'string' && v['id'] && v['id'].length <= ID_MAX ? v['id'] : null
  const title = typeof v['title'] === 'string' ? oneLine(v['title'], TITLE_EDIT_MAX + 1) || null : null
  const updated = typeof v['updatedAt'] === 'string' ? msFromIso(v['updatedAt']) : null
  if (!id || title === null || updated === null || !('url' in v)) return null
  return {
    id,
    title,
    url: httpsUrl(v['url']),
    updatedAt: new Date(updated).toISOString(),
    name: whole(v['name'], NAME_MAX),
    mine: typeof v['mine'] === 'boolean' ? v['mine'] : null,
    owner: (typeof v['owner'] === 'string' && oneLine(v['owner'], OWNER_MAX)) || null,
  }
}

/** A result's own object: `structuredContent`, or its `data` when the server wraps results as `{ data: <result> }`. */
const unwrap = (structured: unknown): unknown => (isRecord(structured) && isRecord(structured['data']) ? structured['data'] : structured)

/** One `list_sites` page: its sites and the total. Throws a ContractError when it is not a site list. */
export function parseListPage(structuredContent: unknown, tool: string): { sites: McpSite[]; total: number } {
  const structured = unwrap(structuredContent)
  const total = isRecord(structured) ? structured['total'] : null
  if (!isRecord(structured) || !Array.isArray(structured['sites']) || !Number.isInteger(total) || (total as number) < 0 || (total as number) > SITES_MAX) {
    throw new ContractError(`its ${tool} result isn't a site list`)
  }
  const sites = structured['sites'].map(toSite)
  if (sites.some((s) => s === null)) throw new ContractError(`its ${tool} result has a site without an id, title, url or updatedAt`)
  return { sites: sites as McpSite[], total: total as number }
}

/** The `{ site }` an update answers. Throws a ContractError when it holds no valid site. */
export function parseSiteResult(structuredContent: unknown, tool: string): McpSite {
  const structured = unwrap(structuredContent)
  const site = isRecord(structured) ? toSite(structured['site']) : null
  if (!site) throw new ContractError(`its ${tool} result isn't a site`)
  return site
}

/**
 * Every site the collection lists: pages asked with `offset` (no `limit`, so the server picks its page size) until
 * Orbit holds the latest page's `total` (a site published meanwhile is read too) or a page adds none (empty, or a
 * server that ignores offset). However many pages it takes; what bounds it is that a total is at most SITES_MAX
 * (parseListPage) and every page must add sites. Newest update first.
 */
export async function listAllSites(call: CallTool, tool: string): Promise<McpSite[]> {
  const byId = new Map<string, McpSite>()
  for (;;) {
    const page = parseListPage(await call(tool, byId.size ? { offset: byId.size } : {}), tool)
    const before = byId.size
    for (const s of page.sites) byId.set(s.id, s)
    if (byId.size > SITES_MAX) throw new ContractError(`its ${tool} listed more than ${SITES_MAX} sites`)
    if (byId.size >= page.total || byId.size === before) break
  }
  return [...byId.values()].sort(newestFirst)
}

/** Changes a site's title; resolves with the site as the server now has it. */
export async function updateTitle(call: CallTool, tool: string, id: string, title: string): Promise<McpSite> {
  const t = title.trim()
  if (!t) throw new ToolCallError('A title cannot be empty.')
  return parseSiteResult(await call(tool, { id, title: t }), tool)
}

/**
 * Changes a site's address. When the change breaks the old link, Orbit sends `confirmOldLinkBreaks: true` only with the
 * user's explicit confirm (`confirmed`); without it, the change is refused here and never reaches the server.
 */
export async function updateName(call: CallTool, c: Pick<Collection, 'updateName' | 'nameBreaksLinks'>, id: string, name: string, confirmed: boolean): Promise<McpSite> {
  if (!c.updateName) throw new ToolCallError("This collection can't change a site's address.")
  const n = name.trim()
  if (!n) throw new ToolCallError('An address cannot be empty.')
  if (c.nameBreaksLinks && !confirmed) throw new ToolCallError('Changing the address breaks the old link: confirm it first.')
  return parseSiteResult(await call(c.updateName, { id, name: n, ...(c.nameBreaksLinks ? { confirmOldLinkBreaks: true } : {}) }), c.updateName)
}
