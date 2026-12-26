/**
 * Site collections, read live through the agent CLIs: every server either CLI has that offers the site contract
 * (contract.ts) is a collection, each called through the CLI that has its server connected (Claude first, Codex when
 * only Codex has it). refresh() reads them all again, read() answers from the last read, or from the saved copy (store)
 * before a launch's first. Orbit holds no credential: each CLI signs in itself.
 */
import { SITES_REFRESH_AFTER_MS } from '../../../shared/sites'
import { errorMessage } from '../../../shared/errors'
import { type CollectionProblem, type CollectionSite, type McpSite, newestFirst, type SiteCli, type SiteCollection } from '../../../shared/siteCollections'
import { oneLine } from '../../../shared/text'
import { safeLine } from '../../../shared/untrusted'
import { latestFetch } from '../../latestFetch'
import { type RefreshResult, STOPPED } from '../types'
import { isRecord } from '../../../shared/guards'
import { savedList, type SiteStore } from '../saved'
import { type Collection, collectionsOf, listAllSites, toSite, updateName, updateTitle } from './contract'
import { type CallTool, type CliServer, type CliSession, type OpenCli, ToolCallError } from './types'

/** How much of a reason, and of a server's name, Orbit shows. */
const REASON_MAX = 300
const LABEL_MAX = 80

/** The CLIs in the order a collection is called through: Claude first. */
const CLIS: SiteCli[] = ['claude', 'codex']
const CLI_NAME: Record<SiteCli, string> = { claude: 'Claude Code', codex: 'Codex' }

/** What Orbit knows of one collection: where it lives, and its last read. The saved copy keeps all of it. */
export interface Known {
  key: string
  /** The server's own name and the prefix: the same collection, whichever CLI has it. */
  identity: string
  label: string
  cli: SiteCli
  /** The server's name in that CLI. */
  server: string
  connector: boolean
  collection: Collection
  sites: McpSite[]
  error: string | null
  readAt: string | null
}

const str = (v: unknown): v is string => typeof v === 'string'
const strOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string'

/** A collection as the saved copy holds it (all of Known), or null when it is not one. */
function savedCollection(v: unknown): Known | null {
  if (!isRecord(v) || !isRecord(v.collection)) return null
  const c = v.collection
  const sites = savedList(v.sites, toSite)
  const cli = CLIS.find((x) => x === v.cli)
  const strings = [v.key, v.identity, v.label, v.server, c.prefix, c.list].every(str) && [v.error, v.readAt, c.title, c.updateTitle, c.updateName].every(strOrNull)
  if (!strings || !cli || !sites || typeof v.connector !== 'boolean' || typeof c.nameBreaksLinks !== 'boolean') return null
  return {
    key: v.key as string,
    identity: v.identity as string,
    label: oneLine(v.label as string, LABEL_MAX),
    cli,
    server: v.server as string,
    connector: v.connector,
    collection: {
      prefix: c.prefix as string,
      title: c.title as string | null,
      list: c.list as string,
      updateTitle: c.updateTitle as string | null,
      updateName: c.updateName as string | null,
      nameBreaksLinks: c.nameBreaksLinks,
    },
    sites,
    error: v.error === null ? null : safeLine(v.error as string, REASON_MAX),
    readAt: v.readAt as string | null,
  }
}

/** The saved copy's collections (siteStore's parse). */
export const parseSavedCollections = (raw: unknown): Known[] | null => savedList(raw, savedCollection)

/** A server's name as the page shows it: a claude.ai connector without Claude's `claude.ai ` in front. */
const shownName = (s: CliServer): string => oneLine(s.connector ? s.name.replace(/^claude\.ai /, '') : s.name, LABEL_MAX)

/** Where the user signs in to a collection's server, by where it is installed. */
function signIn(k: Pick<Known, 'cli' | 'server' | 'connector' | 'label'>): string {
  if (k.connector) return `Sign in to ${k.label}: claude.ai Settings > Connectors.`
  if (k.cli === 'claude') return `Sign in to ${k.label}: run /mcp in Claude Code and choose ${k.server}.`
  return `Sign in to ${k.label}: run codex mcp login ${k.server}.`
}

/**
 * Whether a CLI's error says the server's sign-in is missing (Claude Code: "requires authentication"), as opposed to a
 * server's own refusal, which keeps its words even when it mentions signing in.
 */
const needsSignIn = (message: string): boolean => /requires authentication|authentication required|not logged in|\bunauthori[sz]ed\b/i.test(message)

/** Why a collection's read or change failed, as the page shows it. */
function failure(k: Known, err: unknown, prefix: string): string {
  const why = errorMessage(err)
  return needsSignIn(why) || why === signIn(k) ? signIn(k) : `${prefix}${safeLine(why, REASON_MAX)}`
}

/** `sites` with `site` in it, as the server now has it, newest change first. */
const withSite = (sites: McpSite[], site: McpSite): McpSite[] => [site, ...sites.filter((s) => s.id !== site.id)].sort(newestFirst)

/**
 * Each collection as the page gets it. Its identity holds across CLIs only while it names one collection: two
 * installations of the same server in one CLI (prod and staging, say) keep their own keys as their identities, so a
 * site of one never shares a group with the other's.
 */
const views = (all: Known[]): SiteCollection[] => all.map((k) => view(k, all.some((o) => o !== k && o.identity === k.identity)))

const serverId = (k: Known) => `mcp-server:${k.identity.replace('\0', ':')}`

function view(k: Known, shared: boolean): SiteCollection {
  const serverIdentity = serverId(k)
  return {
    key: k.key,
    // Its own prefix, so a server's identity never reads as some installation's key.
    identity: shared ? k.key : serverIdentity,
    ...(shared && { serverIdentity }),
    label: k.label,
    via: k.cli,
    sites: k.sites.map((s) => ({ key: `${k.key}:${s.id}`, ...s })),
    error: k.error,
    readAt: k.readAt,
    hasMine: k.sites.some((s) => s.mine !== null),
    canChangeTitle: k.collection.updateTitle !== null,
    canChangeAddress: k.collection.updateName !== null,
    addressBreaksLinks: k.collection.nameBreaksLinks,
  }
}

export interface SiteCollectionsReader {
  /** Every collection from the last read, by label. */
  read(): SiteCollection[]
  /** A recent contract match only. Never implies access to its contents or account. */
  collectionHint?(provider: string, connector: boolean): boolean
  /** Why an installed CLI could not be read on the last read (it may have collections Orbit could not see). */
  problems(): CollectionProblem[]
  /**
   * Reads every collection again (latestFetch: one while a read runs joins it, a forced one stops it and starts
   * another). Says whether what it found differs and whether every collection was read.
   */
  refresh(force?: boolean): Promise<RefreshResult>
  /** Changes a site's title through its collection's CLI; resolves with the site as the server now has it. */
  changeTitle(collectionKey: string, id: string, title: string, expectedServer?: string): Promise<CollectionSite>
  /** Changes a site's address; `confirmed` is the user's explicit confirm when the change breaks the old link. */
  changeAddress(collectionKey: string, id: string, name: string, confirmed: boolean, expectedServer?: string): Promise<CollectionSite>
  /** Stops every read and change; settles once each CLI it started is gone. */
  dispose(): Promise<void>
  /** When the read its saved copy held at launch was made (epoch ms); null with none, or one whose read did not work in full. */
  readonly savedAt: number | null
}

/** A CLI started for one job, and its servers: each null when the CLI is not installed or could not say (`error`). */
interface Started {
  session: CliSession | null
  servers: CliServer[] | null
  error: string | null
}

export function siteCollectionsReader({
  open,
  onChange = () => {},
  now = () => new Date(),
  store,
}: {
  open: OpenCli
  onChange?: () => void
  now?: () => Date
  /** Where the last read is kept across launches: listed at once, before any read. */
  store?: SiteStore<Known[]>
}): SiteCollectionsReader {
  const saved = store?.load() ?? null
  let known: Known[] = saved?.value ?? []
  /** When the read `known` came from was made, for the saved copy: null when it did not work in full. */
  let readAtMs = saved?.fetchedAt ?? null
  const save = () => store?.save({ value: known, fetchedAt: readAtMs })
  /** The changes under way, each with its stop: dispose() stops them and waits for their CLIs to exit. */
  const changes = new Map<Promise<unknown>, AbortController>()
  /** The changes that landed since the last read finished: a read running puts the ones after its start over its list. */
  const changed: { key: string; identity: string; site: McpSite }[] = []
  /** Why an installed CLI could not be read on the last read. */
  let problems: CollectionProblem[] = []
  let disposed = false

  /**
   * Runs `fn` with each CLI in `clis` starting at once (`started`: its session and servers, `only` the server a change
   * needs), then stops every session it started, and each one `signal` stops at once.
   */
  async function withClis<T>(clis: SiteCli[], signal: AbortSignal, only: string | undefined, fn: (started: Map<SiteCli, Promise<Started>>) => Promise<T>): Promise<T> {
    const sessions: CliSession[] = []
    const close = () => Promise.all(sessions.map((s) => s.close()))
    signal.addEventListener('abort', () => void close(), { once: true })
    const started = new Map(
      clis.map((cli) => [
        cli,
        (async (): Promise<Started> => {
          let session: CliSession | null = null
          try {
            session = await open(cli, signal)
            if (!session) return { session: null, servers: null, error: null }
            sessions.push(session)
            // Opened as the job was stopped: stopped too, so nothing it starts runs on.
            if (signal.aborted) void session.close()
            // A list that may be missing servers is read, and the read counts as failed (not fresh): the next one retries.
            const { list, partial } = await session.servers(only)
            return { session, servers: list, error: partial }
          } catch (err) {
            return { session, servers: null, error: errorMessage(err) }
          }
        })(),
      ]),
    )
    try {
      return await fn(started)
    } finally {
      await Promise.all(started.values())
      await close()
    }
  }

  async function readAll(signal: AbortSignal): Promise<RefreshResult> {
    const before = JSON.stringify(views(known))
    const problemsBefore = JSON.stringify(problems)
    const changedBefore = changed.length
    const { next, failures } = await withClis(CLIS, signal, undefined, async (started) => {
      const result: Known[] = []
      const reads: Promise<void>[] = []
      // A collection is one server's prefix: one the CLI before already claimed (the same server there) is that one's.
      // Two servers of one CLI are two collections, even when they run the same software.
      const claimedBy = new Map<string, SiteCli>()
      const claim = (cli: SiteCli, { session, servers }: Started) => {
        for (const server of servers ?? []) {
          if (server.status !== 'connected') continue
          const collections = collectionsOf(server.tools)
          for (const collection of collections) {
            const identity = `${server.serverName ?? server.name}\0${collection.prefix}`
            const owner = claimedBy.get(identity)
            if (owner !== undefined && owner !== cli) continue
            claimedBy.set(identity, cli)
            const key = `mcp:${cli}:${server.name}:${collection.prefix}`
            const display = shownName(server)
            const label = collection.title ?? (collections.length > 1 && collection.prefix ? `${display} · ${collection.prefix}` : display)
            const last = known.find((k) => k.key === key && k.identity === identity)
            const k: Known = { key, identity, label, cli, server: server.name, connector: server.connector, collection, sites: last?.sites ?? [], error: null, readAt: last?.readAt ?? null }
            result.push(k)
            reads.push(
              (async () => {
                try {
                  if (session!.cannotCall) throw new ToolCallError(session!.cannotCall)
                  k.sites = await listAllSites((tool, args) => session!.call(server.name, tool, args), collection.list)
                  k.readAt = now().toISOString()
                } catch (err) {
                  k.error = failure(k, err, `Couldn't read ${label}: `)
                }
              })(),
            )
          }
        }
      }
      // Each CLI claims in order as soon as its servers are known, so Claude's collections are read while Codex still
      // lists; a CLI that cannot call tools for Orbit claims only what no other CLI has (to say why).
      const all = new Map<SiteCli, Started>()
      for (const cli of CLIS) {
        const s = await started.get(cli)!
        all.set(cli, s)
        if (!s.session?.cannotCall) claim(cli, s)
      }
      for (const [cli, s] of all) if (s.session?.cannotCall) claim(cli, s)
      await Promise.all(reads)
      // A collection read before and not read now (another CLI may have it) stays, with its last list and why: its
      // server waits on a sign-in, is down or still starting, or its CLI failed to start or list. One whose server is gone
      // from its CLI goes.
      for (const k of known) {
        // Read now: under its own key, or (the same server) through the other CLI.
        if (result.some((r) => r.key === k.key || (r.cli !== k.cli && r.identity === k.identity))) continue
        const s = all.get(k.cli)!
        const status = s.servers?.find((x) => x.name === k.server)?.status
        // Connected, with its catalog read and no such collection: the server no longer offers it. (A list that may be
        // partial can only be missing servers, not one server's tools.)
        if (status === 'connected') continue
        if (status === 'needs-auth') result.push({ ...k, error: signIn(k) })
        else if (s.error) result.push({ ...k, error: `Couldn't read ${k.label}: ${safeLine(s.error, REASON_MAX)}` })
        else if (status !== undefined) result.push({ ...k, error: `Couldn't read ${k.label}: its server isn't connected right now.` })
      }
      // An installed CLI that could not start or list, shown even when it had no collection before.
      const failures = [...all].flatMap(([cli, s]) => (s.error ? [{ via: cli, message: `Couldn't check ${CLI_NAME[cli]} for site collections: ${safeLine(s.error, REASON_MAX)}` }] : []))
      return { next: result.sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key)), failures }
    })
    // Stopped by a forced refresh or the quit: the read that replaced it, if any, answers.
    if (signal.aborted) return STOPPED
    // A change that landed while this read ran is newer than what the read found; put over it with no wait between this
    // and the list taking its place, so none lands in between.
    for (const { key, identity, site } of changed.slice(changedBefore)) {
      const k = next.find((r) => r.key === key && r.identity === identity)
      if (k) k.sites = withSite(k.sites, site)
    }
    known = next
    problems = failures
    readAtMs = failures.length === 0 ? now().getTime() : null
    save()
    // Every change is now in `known`: the ones before this read began were on the server when it read, the ones during
    // it are put over it above. Only one read finishes at a time (latestFetch; a stopped one returns above).
    changed.length = 0
    // Fresh unless a CLI failed: a collection's own error (a sign-in, a refusal) stays until the next read in
    // SITES_REFRESH_AFTER_MS or a forced one, as no fresh start of every CLI would fix it.
    return { changed: JSON.stringify(views(known)) !== before || JSON.stringify(failures) !== problemsBefore, ok: failures.length === 0 }
  }

  const fetches = latestFetch(readAll, STOPPED)

  /** Runs a change on one collection, through a CLI started for it, and puts the site the server answers in the list. */
  async function change(collectionKey: string, expectedServer: string | undefined, run: (call: CallTool, c: Collection) => Promise<McpSite>): Promise<CollectionSite> {
    if (disposed) throw new Error('Orbit is quitting.')
    const k = known.find((x) => x.key === collectionKey)
    if (!k) throw new Error('This collection is no longer listed.')
    // The window may still be showing the previous provider at this installation.
    if (expectedServer !== undefined && serverId(k) !== expectedServer) throw new Error('This collection changed. Refresh, then try again.')
    const stop = new AbortController()
    const done = withClis([k.cli], stop.signal, k.server, async (started) => {
      const { session, servers, error } = await started.get(k.cli)!
      if (!session) throw new Error(error ?? `${CLI_NAME[k.cli]} is not installed.`)
      if (session.cannotCall) throw new ToolCallError(session.cannotCall)
      if (!servers) throw new Error(error ?? `${CLI_NAME[k.cli]} listed no servers.`)
      const server = servers?.find((s) => s.name === k.server)
      if (server?.status === 'needs-auth') throw new ToolCallError(signIn(k))
      if (server?.status !== 'connected') throw new ToolCallError(`${k.label} is not connected right now.`)
      // The collection as the server offers it now: the same server software, the same prefix, and its tools and
      // link-break hint as they are now, not as the last read saw them.
      const collection = collectionsOf(server.tools).find((c) => c.prefix === k.collection.prefix)
      if (!collection || `${server.serverName ?? server.name}\0${collection.prefix}` !== k.identity) {
        throw new ToolCallError(`${k.label} changed since it was read. Refresh, then try again.`)
      }
      return run((tool, args) => session.call(k.server, tool, args), collection)
    })
    changes.set(done, stop)
    let site: McpSite
    try {
      site = await done
    } catch (err) {
      throw new Error(failure(k, err, ''))
    } finally {
      changes.delete(done)
    }
    // On the collection as it is now (a read may have replaced it meanwhile), and kept for a read still running.
    const current = known.find((x) => x.key === collectionKey && x.identity === k.identity)
    if (current) current.sites = withSite(current.sites, site)
    changed.push({ key: collectionKey, identity: k.identity, site })
    save()
    onChange()
    return { key: `${k.key}:${site.id}`, ...site }
  }

  return {
    read: () => views(known),
    collectionHint(provider, connector) {
      const time = now().getTime()
      return !disposed && known.some(c => {
        if (c.cli !== provider || (connector && !c.connector) || c.error || !c.readAt) return false
        const age = time - Date.parse(c.readAt)
        return age >= 0 && age < SITES_REFRESH_AFTER_MS
      })
    },
    problems: () => problems,
    savedAt: saved?.fetchedAt ?? null,
    refresh: (force) => fetches.refresh(force),
    changeTitle: (collectionKey, id, title, expectedServer) =>
      change(collectionKey, expectedServer, (call, c) => {
        if (!c.updateTitle) throw new ToolCallError("This collection can't change a site's title.")
        return updateTitle(call, c.updateTitle, id, title)
      }),
    changeAddress: (collectionKey, id, name, confirmed, expectedServer) => change(collectionKey, expectedServer, (call, c) => updateName(call, c, id, name, confirmed)),
    async dispose() {
      disposed = true
      for (const stop of changes.values()) stop.abort()
      await Promise.allSettled([fetches.dispose(), ...changes.keys()])
    },
  }
}
