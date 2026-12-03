import { delimiter, join } from 'node:path'
import { parseFileLines } from '../../../shared/attachments'
import { startedIn } from '../../../shared/outside'
import { isPlainRef, resumeCommand } from '../../../shared/runs'
import { codexHome } from '../../providers/codex/lockdown'
import { CODEX_CLIENT_NAME } from '../../providers/codex/adapter'
import { findRollout } from '../../providers/codex/rollout'
import type { ProviderHistory } from '../../providers/types'
import type { Thread } from '../../providers/codex/protocol/v2/Thread'
import type { ThreadListParams } from '../../providers/codex/protocol/v2/ThreadListParams'
import type { ThreadListResponse } from '../../providers/codex/protocol/v2/ThreadListResponse'
import type { ThreadSourceKind } from '../../providers/codex/protocol/v2/ThreadSourceKind'
import { codexIndexPath, readCodexIndex } from '../codexIndex'
import { parseCodexThread } from '../thread/codex'
import type { OutsideSession, SessionSource } from './types'
import { nonEmpty } from './util'

/** thread/list page size. */
export const CODEX_PAGE_SIZE = 50
/** At most this many thread/list pages per listing (10,000 threads), whatever cursors the server hands back. */
export const CODEX_MAX_PAGES = 200

/** Codex source kinds Chad starts by hand: the CLI, and the Codex app (which records as vscode). */
export const INTERACTIVE_CODEX_SOURCES: ThreadSourceKind[] = ['cli', 'vscode']

/** A thread's source kind as one word: `cli`, `vscode`, `exec`, `subAgent`, ... */
const sourceKind = (source: Thread['source']): string => (typeof source === 'string' ? source : Object.keys(source)[0] ?? 'unknown')

/** A thread's preview as its first message: without the lines that carried files Orbit attached, or the first file's name when they were all of it. */
const previewMessage = (preview: string): string => {
  const { text, files } = parseFileLines(preview, 'start')
  return text || (files[0] ?? preview)
}

/** Where Codex writes its session rollouts: $CODEX_HOME/sessions, else ~/.codex/sessions. */
export function codexSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(codexHome(env), 'sessions')
}

/**
 * Why a thread is not one Chad started by hand, or null: Orbit's own app-server created it (it records its clientInfo
 * name as the originator), or it came from a non-interactive source (exec, a sub-agent).
 */
function exclusion(t: Thread, kind: string): string | null {
  if (t.originator === CODEX_CLIENT_NAME) return 'orbit thread'
  if (!(INTERACTIVE_CODEX_SOURCES as string[]).includes(kind)) return 'non-interactive source'
  return null
}

/** The one call listing needs from a Codex app-server connection (CodexAdapter.call). */
export interface CodexCaller {
  call<T = unknown>(method: string, params: unknown): Promise<T>
}

/**
 * Read-only: Codex threads updated at or after `since`, newest first, through thread/list in pages of 50 from the
 * interactive sources (CLI and the Codex app; sub-agent and exec threads are not sessions Chad started). Paging stops
 * at the first thread older than `since`, at a repeated cursor, or after CODEX_MAX_PAGES pages. Ephemeral threads
 * and threads with no first message (empty preview) are skipped; Orbit's own and non-interactive threads are listed as
 * excluded. A `cli` thread was started in a terminal. The app-server keeps whole seconds, so `since` is compared in whole seconds: a thread updated in the
 * cursor's own second is listed again (the store folds the repeat) rather than missed.
 */
export async function listCodexSessions(codex: CodexCaller, since: number, env: NodeJS.ProcessEnv = process.env): Promise<OutsideSession[]> {
  const sinceSec = Math.floor(since / 1000)
  const cwd = codexCwdFilter(env)
  const sessions: OutsideSession[] = []
  const params: Omit<ThreadListParams, 'cursor'> = {
    limit: CODEX_PAGE_SIZE,
    sortKey: 'updated_at',
    sortDirection: 'desc',
    sourceKinds: INTERACTIVE_CODEX_SOURCES,
    ...(cwd ? { cwd } : {}),
  }
  for await (const page of codexThreadPages(codex, params)) {
    for (const t of page) {
      if (t.updatedAt < sinceSec) return sessions
      if (t.ephemeral || !t.preview.trim()) continue
      const kind = sourceKind(t.source)
      sessions.push({
        provider: 'codex',
        nativeRef: t.id,
        folder: t.cwd || null,
        title: nonEmpty(t.name),
        firstMessage: previewMessage(t.preview),
        lastActivityAt: t.updatedAt * 1000,
        startedAt: t.createdAt * 1000,
        startedIn: startedIn('codex', undefined, kind),
        excluded: exclusion(t, kind),
        parentRef: t.parentThreadId,
      })
    }
  }
  return sessions
}

/**
 * thread/list's pages for `params` (the cursor set per page), in order, until the last page, a cursor already
 * followed (a server handing back the same page would loop forever), or CODEX_MAX_PAGES pages.
 */
export async function* codexThreadPages(codex: CodexCaller, params: Omit<ThreadListParams, 'cursor'>): AsyncGenerator<Thread[]> {
  let cursor: string | null = null
  const seenCursors = new Set<string>()
  for (let pages = 0; pages < CODEX_MAX_PAGES; pages++) {
    const page: ThreadListResponse = await codex.call<ThreadListResponse>('thread/list', { ...params, cursor } satisfies ThreadListParams)
    yield page.data
    if (!page.nextCursor || seenCursors.has(page.nextCursor)) return
    seenCursors.add(page.nextCursor)
    cursor = page.nextCursor
  }
}

/**
 * Test only: ORBIT_OUTSIDE_CODEX_CWD (folders joined by the path delimiter) restricts the Codex listing to threads
 * whose cwd is exactly one of them, so acceptance runs never list real threads. Unset: no restriction.
 */
function codexCwdFilter(env: NodeJS.ProcessEnv): string[] | null {
  const folders = (env['ORBIT_OUTSIDE_CODEX_CWD'] ?? '').split(delimiter).filter((f) => f.trim())
  return folders.length ? folders : null
}

/** At most this many thread ids per archived check (thread/list's includedThreadIds limit). */
export const CODEX_ARCHIVED_CHECK = 100

/** Read-only: which of these Codex threads (at most CODEX_ARCHIVED_CHECK) are archived, in one thread/list call. */
export async function listArchivedCodexIds(codex: CodexCaller, ids: string[]): Promise<Set<string>> {
  const asked = ids.slice(0, CODEX_ARCHIVED_CHECK)
  if (!asked.length) return new Set()
  const params: ThreadListParams = { archived: true, includedThreadIds: asked, limit: asked.length }
  const page = await codex.call<ThreadListResponse>('thread/list', params)
  const wanted = new Set(asked)
  return new Set(page.data.map((t) => t.id).filter((id) => wanted.has(id)))
}

/**
 * The Codex source: threads from the app-server's thread/list, with archived state asked of it on demand, and the
 * names the Codex app gives threads from its session index (codexIndex), which a rename alone never moves in the list.
 */
export function codexSource(deps: {
  codex: CodexCaller
  readHistory: (nativeRef: string) => Promise<ProviderHistory | null>
  env?: NodeJS.ProcessEnv
}): SessionSource {
  // Paths are read from `env` when used, never when built: the launch builds this before the terminal's environment
  // (CODEX_HOME) is in.
  const env = deps.env ?? process.env
  return {
    provider: 'codex',
    list: (since) => listCodexSessions(deps.codex, since, env),
    // The app-server keeps whole seconds, so a cursor never takes the listing start's partial second.
    cursorCap: (listStart) => Math.floor(listStart / 1000) * 1000,
    folders: () => [codexSessionsDir(env)],
    // Only the index is watched: the rest of $CODEX_HOME (logs, databases) is written all the time.
    appTitles: { file: () => codexIndexPath(env), read: (from) => readCodexIndex(codexIndexPath(env), from) },
    archived: (refs) => listArchivedCodexIds(deps.codex, refs),
    readHistory: deps.readHistory,
    recordPath: (ref) => findRollout(ref, env),
    parseThread: parseCodexThread,
    open: (s) => ({
      url: isPlainRef(s.nativeRef) ? `codex://threads/${s.nativeRef}` : null,
      resume: resumeCommand({ provider: 'codex' }, s.nativeRef),
    }),
  }
}
