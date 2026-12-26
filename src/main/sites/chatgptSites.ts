/**
 * ChatGPT Sites, listed live through Codex's own Sites connector on Codex's own ChatGPT login: Orbit adds no sign-in.
 * Codex records hold no structured publish calls for them, and OpenAI has no public API, so the list comes from the
 * connector tool the Sites plugin's skill uses, `sites.list_sites` on the `codex_apps` MCP server, called directly
 * through an app-server (`mcpServer/tool/call` on an ephemeral thread; no turn runs, so no model sees anything).
 * Probed 2026-12-07 on codex-cli 0.173: one page holds up to 50, `cursor` pages on, and `include_editable` lists the
 * Sites shared with the account to edit beside the ones it owns (ChatGPT's own Sites list and its Shared with you).
 * Each fetch runs its own app-server child, as Codex Cloud's runs its own CLI: its thread, its failure and its stop
 * touch nothing Orbit's runs share, and it ends with the fetch.
 */
import { errorMessage } from '../../shared/errors'
import { isRecord, trimmedText } from '../../shared/guards'
import type { Site, SiteSourceId } from '../../shared/sites'
import { oneLine } from '../../shared/text'
import { safeLine } from '../../shared/untrusted'
import { httpUrl } from '../../shared/urls'
import { latestFetch } from '../latestFetch'
import { allPages } from '../providers/codex/pages'
import { openAppServer, type Rpc, type SpawnAppServer, startEphemeralThread } from '../providers/codex/appServer'
import { resultText } from './mcp/types'
import { savedList, type SiteStore } from './saved'
import { type RefreshResult, type SessionOf, type SiteEdits, type SiteReader, STOPPED } from './types'

const SOURCE: SiteSourceId = 'chatgpt-sites'
const siteKey = (id: string): string => `${SOURCE}:${id}`

/** Where Codex serves its apps (connectors) as MCP tools, and the Sites connector's list tool on it. */
export const CODEX_APPS_SERVER = 'codex_apps'
export const LIST_SITES_TOOL = 'sites.list_sites'
/** The most a page holds (the tool's own maximum). */
const PAGE_LIMIT = 50
/** How much of a title and of a failure Orbit keeps. */
const TITLE_MAX = 200
const REASON_MAX = 200

/** One Site as the list gave it: only what a row shows. */
export interface ChatgptSite {
  id: string
  title: string
  url: string
  updatedAt: string | null
  /** The Codex thread that last edited it, when the list names one. */
  threadId: string | null
}

/**
 * A Site's address when it is one Orbit opens: an https page on chatgpt.site (where Sites publish) or chatgpt.com.
 * Null for anything else.
 */
export function siteUrl(raw: unknown): string | null {
  const url = httpUrl(raw)
  if (url?.protocol !== 'https:') return null
  const host = url.hostname
  return host === 'chatgpt.com' || host.endsWith('.chatgpt.site') ? url.href : null
}

/**
 * One item of the list, or null when it has no id or no live address Orbit opens: a Site only saved or previewed is not
 * published, and its preview address is not one to share.
 */
function toSite(v: unknown): ChatgptSite | null {
  if (!isRecord(v)) return null
  const id = trimmedText(v.id)
  const url = siteUrl(v.current_live_url)
  if (!id || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(id) || !url) return null
  const updated = typeof v.updated_at === 'string' ? Date.parse(v.updated_at) : NaN
  const context = isRecord(v.latest_edit_context) ? v.latest_edit_context : null
  return {
    id,
    title: (typeof v.title === 'string' && oneLine(v.title, TITLE_MAX)) || trimmedText(v.slug) || 'Untitled site',
    url,
    updatedAt: Number.isNaN(updated) ? null : new Date(updated).toISOString(),
    threadId: trimmedText(context?.codex_thread_id),
  }
}

/** A page of the tool's answer: its Sites and the cursor of the next page (null on the last). Throws for another shape. */
export function parseSitesPage(result: unknown): { sites: ChatgptSite[]; cursor: string | null } {
  if (!isRecord(result)) throw new Error('The Sites connector answered with something Orbit cannot read.')
  if (result.isError === true) {
    const text = resultText(result.content)
    throw new Error(`The Sites connector refused the list${text ? `: ${safeLine(text, REASON_MAX)}` : '.'}`)
  }
  const page = result.structuredContent
  if (!isRecord(page) || !Array.isArray(page.items)) throw new Error("The Sites connector's list has no items.")
  return { sites: page.items.map(toSite).filter((s): s is ChatgptSite => s !== null), cursor: trimmedText(page.cursor) }
}

/** The user's own MCP servers by name, read through an app-server. */
export type UserServers = (rpc: Rpc) => Promise<string[]>

/**
 * The MCP servers the user's config names, from `config/read`, which starts none of them (`mcpServerStatus/list` starts
 * each one to list its tools: probed on codex-cli 0.173, 2026-12-07).
 */
export const configuredMcpServers: UserServers = async (rpc) => {
  const { config } = (await rpc('config/read', {})) as { config?: Record<string, unknown> }
  return isRecord(config?.mcp_servers) ? Object.keys(config.mcp_servers) : []
}

/**
 * Every Site the account owns or has been shared to edit, through `rpc` (an app-server, initialized): an ephemeral
 * read-only thread in `cwd` with `userServers` off, the Sites tool's presence on codex_apps checked first, then every
 * page. Null when Codex has no Sites connector (the plugin is not installed or is off): nothing to list, not a failure.
 * Throws a sentence when Codex is not signed in, or the connector fails.
 */
export async function listChatgptSites(rpc: Rpc, cwd: string, userServers: UserServers = configuredMcpServers): Promise<ChatgptSite[] | null> {
  // Locked down as Orbit's other Codex threads are, but with apps and plugins on: the Sites connector is one. The
  // user's own MCP servers stay off (nothing of theirs starts per fetch), as do the turn-end notify program and hooks.
  const servers = await userServers(rpc)
  const threadId = await startEphemeralThread(rpc, cwd, Object.fromEntries(servers.map((name) => [name, false])))
  const status = (await rpc('mcpServerStatus/list', { threadId, serverName: CODEX_APPS_SERVER, detail: 'toolsAndAuthOnly' })) as {
    data?: { name: string; tools?: Record<string, unknown>; toolsError?: string | null; authStatus?: string }[]
  }
  const server = status.data?.find((s) => s.name === CODEX_APPS_SERVER)
  if (server?.authStatus === 'notLoggedIn') throw new Error('Codex is not signed in to ChatGPT. Open the ChatGPT app and sign in.')
  // A failed discovery is no empty catalog: the Sites are unknown, not gone.
  if (server?.toolsError) throw new Error(`Codex could not list its connectors' tools: ${safeLine(server.toolsError, REASON_MAX)}`)
  if (!server?.tools?.[LIST_SITES_TOOL]) return null
  return allPages('ChatGPT Sites', async (cursor) => {
    const result = await rpc('mcpServer/tool/call', {
      threadId,
      server: CODEX_APPS_SERVER,
      tool: LIST_SITES_TOOL,
      // A cursor holds only for the arguments that made it, so every page sends include_editable.
      arguments: { limit: PAGE_LIMIT, include_editable: true, ...(cursor ? { cursor } : {}) },
    })
    const { sites, cursor: nextCursor } = parseSitesPage(result)
    return { data: sites, nextCursor }
  })
}

/** One fetch of ChatGPT Sites in its own app-server (openAppServer); settles only once that has exited. */
export async function fetchChatgptSites(
  bin: string,
  signal: AbortSignal,
  userServers: UserServers = configuredMcpServers,
  spawn?: SpawnAppServer,
): Promise<ChatgptSite[] | null> {
  const server = await openAppServer(bin, signal, 'Orbit only lists Sites', spawn)
  try {
    return await listChatgptSites(server.rpc, server.cwd, userServers)
  } finally {
    await server.close()
  }
}

/** A Site as the saved copy holds it, read back through the checks a fetched one passes (toSite). */
const savedSite = (v: unknown): ChatgptSite | null =>
  isRecord(v) ? toSite({ id: v.id, title: v.title, current_live_url: v.url, updated_at: v.updatedAt, latest_edit_context: { codex_thread_id: v.threadId } }) : null

/** The saved copy's Sites (siteStore's parse). */
export const parseSavedChatgptSites = (raw: unknown): ChatgptSite[] | null => savedList(raw, savedSite)

/** What the last fetch found: the Sites (none when Codex has no Sites connector), or why there are none. */
type Fetched = { sites: ChatgptSite[] } | { error: string }

/** Build both directions once per current snapshot. Use the last item when a site ID repeats. */
function editIndex(sites: ChatgptSite[]): SiteEdits {
  const bySite = new Map(sites.map((s) => [siteKey(s.id), s]))
  const byThread = new Map<string, string[]>()
  for (const [key, { threadId: thread }] of bySite) {
    if (!thread) continue
    const keys = byThread.get(thread)
    if (keys) keys.push(key)
    else byThread.set(thread, [key])
  }
  return {
    siteKeys: (threadId) => byThread.get(threadId) ?? [],
    titleOf: (key) => bySite.get(key)?.title ?? null,
    threadOf: (key) => bySite.get(key)?.threadId ?? null,
  }
}

export interface ChatgptSitesDeps {
  /** The Codex binary Orbit uses (the ChatGPT app's), or null when it is not installed. */
  codexBinary: () => Promise<string | null>
  /** The Orbit session a Codex thread is, for a row's session link. */
  sessionOf: SessionOf
  fetch?: (bin: string, signal: AbortSignal) => Promise<ChatgptSite[] | null>
  /** Where the last fetch that worked is kept across launches: listed at once, before any fetch. */
  store?: SiteStore<ChatgptSite[]>
  now?: () => number
}

/**
 * ChatGPT Sites from the last fetch: the saved copy (store) before the first fetch of a launch, none with no saved copy
 * or when Codex is not installed, and a problem when the last fetch failed (the saved copy keeps the last that worked).
 * refresh() fetches (latestFetch: one at a time, a forced one replacing the one
 * under way), saying whether what it found differs from the last fetch and whether it worked. dispose() stops every
 * fetch and settles once each child has exited and its folder is gone.
 */
export function chatgptSitesReader(deps: ChatgptSitesDeps): SiteReader {
  const fetchSites = deps.fetch ?? ((bin: string, signal: AbortSignal) => fetchChatgptSites(bin, signal))
  const now = deps.now ?? Date.now
  const saved = deps.store?.load() ?? null
  let last: Fetched | null = saved && { sites: saved.value }
  // Saved titles are available offline. A timestamp cannot verify who is signed in on a new launch.
  let edits = saved ? editIndex(saved.value) : null
  let verified = false
  let account = 0
  let reset = false
  /** The last Sites a fetch found (or the saved copy's): a failed fetch keeps them saved, with no fetch time. */
  let good = saved?.value ?? null

  async function fetchOnce(signal: AbortSignal): Promise<RefreshResult> {
    const started = account
    const before = JSON.stringify(last)
    let found: Fetched
    try {
      const bin = await deps.codexBinary()
      if (signal.aborted) return STOPPED
      found = { sites: bin ? ((await fetchSites(bin, signal)) ?? []) : [] }
    } catch (err) {
      // The tab says which source could not be read; the message says why.
      found = { error: safeLine(errorMessage(err), REASON_MAX) }
    }
    // Stopped by the quit or a forced refresh, even one that finished as it was stopped: the newer fetch, if any,
    // answers, and this one neither writes what it found nor counts as fresh.
    if (signal.aborted || account !== started) return STOPPED
    last = found
    const changed = JSON.stringify(last) !== before
    if ('sites' in found) {
      const gainedEdits = !verified && found.sites.length > 0
      verified = true
      if (changed || !edits) edits = editIndex(found.sites)
      good = found.sites
      deps.store?.save({ value: good, fetchedAt: now() })
      return { changed: changed || gainedEdits, ok: true }
    }
    // Keep the last successful listing on disk, marked stale, and stop answering relationship reads from it.
    verified = false
    edits = null
    if (good) deps.store?.save({ value: good, fetchedAt: null })
    return { changed, ok: false }
  }

  const fetches = latestFetch(fetchOnce, STOPPED)
  return {
    id: SOURCE,
    edits: {
      titleOf: (key) => edits?.titleOf(key) ?? null,
      siteKeys: (threadId) => verified ? edits?.siteKeys(threadId) ?? [] : [],
      threadOf: (key) => verified ? edits?.threadOf(key) ?? null : null,
    },
    accountChanged() {
      account++
      reset = true
      verified = false
      edits = null
      good = null
      last = null
      deps.store?.save({ value: [], fetchedAt: null })
    },
    async read(mode) {
      if (!last) return []
      if ('error' in last) throw new Error(last.error)
      return last.sites.map(
        (s): Site => ({
          key: siteKey(s.id),
          source: SOURCE,
          provider: 'codex',
          title: s.title,
          url: s.url,
          updatedAt: s.updatedAt,
          session: !mode && s.threadId ? deps.sessionOf('codex', s.threadId) : null,
        }),
      )
    },
    savedAt: saved?.fetchedAt ?? null,
    refresh(force) {
      const replace = reset || force
      reset = false
      return fetches.refresh(replace)
    },
    dispose: () => fetches.dispose(),
  }
}

