import type { ProviderHistory } from '../../../src/main/providers/types'
import { claudeSource } from '../../../src/main/outside/sources/claude'
import { codexSource } from '../../../src/main/outside/sources/codex'
import { geminiSource } from '../../../src/main/outside/sources/gemini'
import type { AppState, OutsideSession, SessionSource } from '../../../src/main/outside/sources/types'
import type { WatcherDeps } from '../../../src/main/outside/watcher'
import type { CliProvider, Provider } from '../../../src/shared/types'

const noRecord = async () => null
const noCaller = { call: () => Promise.reject(new Error('no Codex app-server in tests')) }

/**
 * The real sources, for their pure rules only (cursorCap, open): neither is listed, read or watched here, and
 * their env points at folders that do not exist.
 */
export const REAL_SOURCES: Record<CliProvider, SessionSource> = {
  claude: claudeSource({ readHistory: noRecord, live: async () => null, env: { CLAUDE_PROJECTS_DIR: '/nonexistent/orbit-test-claude', CLAUDE_DESKTOP_SESSIONS_DIR: '/nonexistent/orbit-test-desktop', CLAUDE_COWORK_SESSIONS_DIR: '/nonexistent/orbit-test-cowork' } }),
  codex: codexSource({ codex: noCaller, readHistory: noRecord, env: { CODEX_HOME: '/nonexistent/orbit-test-codex' } }),
  gemini: geminiSource({ readHistory: noRecord, home: '/nonexistent/orbit-test-agy' }),
}

/**
 * A source for tests: the provider's real cursor and open rules, listing nothing, watching nothing, with no app state,
 * no archived check and no record or thread, unless `over` gives them.
 */
export function fakeSource(provider: CliProvider, over: Partial<SessionSource> = {}): SessionSource {
  const real = REAL_SOURCES[provider]
  return {
    provider,
    list: async () => [],
    cursorCap: real.cursorCap,
    folders: () => [],
    readHistory: async () => null,
    recordPath: async () => null,
    parseThread: () => ({ items: [], taskCalls: [] }),
    open: real.open,
    ...over,
  }
}

/** The per-provider dependencies the watcher took before it looped over sources; tests still state them this way. */
export interface ProviderDeps {
  /** null: the provider is not listed this scan (the listing fails, so its cursor and observation skip stay as they were). */
  listClaude?: ((since: number, desktop?: Map<string, AppState>) => Promise<OutsideSession[]>) | null
  listCodex?: ((since: number) => Promise<OutsideSession[]>) | null
  /** The Claude desktop app's state; the fake Claude source's archived check reads it too, as the real one does. */
  desktopMeta?: () => Promise<Map<string, DesktopFields>>
  codexArchived?: (ids: string[]) => Promise<Set<string>>
  readHistory?: (provider: Provider, nativeRef: string) => Promise<ProviderHistory | null>
  /** Watched folders; one with `accepts` takes only the writes it accepts (WatchedFolder). */
  folders?: { provider: Provider; dir: string; accepts?: (relativePath: string) => boolean }[]
}

const notListed = (): Promise<OutsideSession[]> => Promise.reject(new Error('not listed in this test'))

/** Claude desktop metadata without the latest turn's summary fields, as the watcher tests state it. */
export type DesktopFields = Omit<AppState, 'summary' | 'wrapUp'>

/** An app state with no summary or wrap-up, from desktop metadata. */
const asAppState = (meta: Map<string, DesktopFields>): Map<string, AppState> =>
  new Map([...meta].map(([ref, m]) => [ref, { summary: null, wrapUp: null, ...m }]))

/**
 * Of these refs, the ones the desktop metadata has archived, or as a scheduled task's run that does not wait on Chad:
 * the real Claude source's archived rule.
 */
const archivedIn = (desktopMeta: () => Promise<Map<string, DesktopFields>>) => async (refs: string[]): Promise<Set<string>> => {
  const meta = await desktopMeta()
  return new Set(refs.filter((ref) => meta.get(ref)?.archived || (meta.get(ref)?.scheduled && !meta.get(ref)?.awaitingPerson)))
}

/** WatcherDeps with a Claude and a Codex fake source built from the per-provider dependencies. */
export function watcherDeps(over: Partial<Omit<WatcherDeps, 'sources'>> & ProviderDeps & Pick<WatcherDeps, 'housekeeper' | 'onChange'>): WatcherDeps {
  const { listClaude, listCodex, desktopMeta, codexArchived, readHistory, folders = [], ...rest } = over
  const dirs = (provider: Provider) => () =>
    folders.filter((f) => f.provider === provider).map((f) => (f.accepts ? { path: f.dir, accepts: f.accepts } : f.dir))
  const history = (provider: Provider) => (readHistory ? { readHistory: (ref: string) => readHistory(provider, ref) } : {})
  const claude = fakeSource('claude', {
    list: listClaude === null ? notListed : (since, ctx) => (listClaude ?? (async () => []))(since, ctx.appState),
    folders: dirs('claude'),
    ...(desktopMeta ? { appState: async () => asAppState(await desktopMeta()), archived: archivedIn(desktopMeta) } : {}),
    ...history('claude'),
  })
  const codex = fakeSource('codex', {
    list: listCodex === null ? notListed : (since) => (listCodex ?? (async () => []))(since),
    folders: dirs('codex'),
    ...(codexArchived ? { archived: codexArchived } : {}),
    ...history('codex'),
  })
  return { ...rest, sources: [claude, codex] }
}

let recordRefs = 0

/**
 * Sessions for the tests that read records (the ticket and usage scans): each a minute older than `now`, under a native
 * ref of its own, unless `over` says otherwise.
 */
export const recordSessions =
  (now: number) =>
  (over: Partial<OutsideSession> = {}): OutsideSession => ({
    provider: 'claude',
    nativeRef: `0000000${recordRefs}-0000-4000-8000-${String(++recordRefs).padStart(12, '0')}`,
    folder: null,
    title: 'Placeholder record ask',
    firstMessage: 'Placeholder record ask',
    lastActivityAt: now - 60_000,
    ...over,
  })

/** A Claude source whose records are files, by native ref. */
export const recordSources = (paths: Map<string, string>, over: Partial<SessionSource> = {}): SessionSource[] => [
  fakeSource('claude', { recordPath: async (ref) => paths.get(ref) ?? null, ...over }),
]
