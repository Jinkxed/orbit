import { delimiter, join } from 'node:path'
import { parseFileLines } from '../../../shared/attachments'
import { startedIn } from '../../../shared/outside'
import { isPlainRef, resumeCommand } from '../../../shared/runs'
import { codexHome } from '../../providers/codex/lockdown'
import { CODEX_CLIENT_NAME } from '../../providers/codex/adapter'
import { findRollout } from '../../providers/codex/rollout'
import { codexSubagentJobs, SUBAGENT_QUIET_MS } from '../../providers/codex/subagents'
import type { ProviderHistory } from '../../providers/types'
import type { Thread } from '../../providers/codex/protocol/v2/Thread'
import type { ThreadListParams } from '../../providers/codex/protocol/v2/ThreadListParams'
import type { ThreadListResponse } from '../../providers/codex/protocol/v2/ThreadListResponse'
import type { ThreadSourceKind } from '../../providers/codex/protocol/v2/ThreadSourceKind'
import { codexIndexPath, readCodexIndex } from '../codexIndex'
import { watchedLastTurn } from '../observe'
import { parseCodexThread } from '../thread/codex'
import type { OutsideSession, SessionSource } from './types'
import { nonEmpty } from './util'
import { CODEX_PAGE_SIZE, codexThreadPages, type CodexCaller } from '../../providers/codex/pages'

/** The link that opens a Codex thread in the Codex app; null for an id that is not a plain one. */
export const codexThreadLink = (threadId: string): string | null => (isPlainRef(threadId) ? `codex://threads/${threadId}` : null)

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
    // From the state database alone: the default listing scans rollouts and drops threads an agent started, such as a
    // ChatGPT dot's tasks on this Mac (thread_source cloud_threads.create) or agent_created_thread ones, which the
    // state database lists like any other.
    useStateDbOnly: true,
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
 * Test only: ORBIT_OUTSIDE_CODEX_CWD (folders joined by the path delimiter) restricts the Codex listing to threads
 * whose cwd is exactly one of them, so acceptance runs never list real threads. Unset: no restriction.
 */
function codexCwdFilter(env: NodeJS.ProcessEnv): string[] | null {
  const folders = (env['ORBIT_OUTSIDE_CODEX_CWD'] ?? '').split(delimiter).filter((f) => f.trim())
  return folders.length ? folders : null
}

/** Codex source kinds of the threads a session spawns to do its work: its sub-agents, reviews and compactions. */
export const SUBAGENT_CODEX_SOURCES: ThreadSourceKind[] = ['subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther']

/**
 * Read-only: the rollouts of the sub-agent threads session `nativeRef` spawned, at any depth, through thread/list's
 * `ancestorThreadId` from the sub-agent sources alone, sorted by path (a rollout's path carries its start time). A
 * thread spawned under a descendant that is not a sub-agent (an interactive thread with a parent, which has its own
 * card and cost) is that thread's, not this session's, so it is left out; one with no parent named is kept, as the
 * server listed it under this session. A thread with no rollout path, and the session's own record, are left out.
 * thread/list returns archived threads only when asked for them alone, and Codex archives a session's sub-agents with
 * the session, so both are listed (two listings, the same filters) and taken together, each thread once: an archived
 * session's cost keeps its sub-agents', and a rescan never forgets usage it had counted.
 */
export async function listCodexSubRecords(codex: CodexCaller, recordPath: string, nativeRef: string): Promise<string[]> {
  const listing = async (archived: boolean): Promise<Thread[]> => {
    const threads: Thread[] = []
    const params: Omit<ThreadListParams, 'cursor'> = {
      limit: CODEX_PAGE_SIZE,
      sortKey: 'created_at',
      sortDirection: 'asc',
      sourceKinds: SUBAGENT_CODEX_SOURCES,
      ancestorThreadId: nativeRef,
      archived,
    }
    for await (const page of codexThreadPages(codex, params)) threads.push(...page)
    return threads
  }
  const byId = new Map((await Promise.all([listing(false), listing(true)])).flat().map((t) => [t.id, t]))
  const threads = [...byId.values()]
  // The session's own sub-agent lineage, grown until it takes in no more threads: a thread joins once its parent has.
  const lineage = new Set([nativeRef])
  const paths: string[] = []
  let left = threads
  for (;;) {
    const joined = left.filter((t) => t.parentThreadId === null || lineage.has(t.parentThreadId))
    if (!joined.length) break
    for (const t of joined) {
      lineage.add(t.id)
      if (t.path && t.path !== recordPath) paths.push(t.path)
    }
    left = left.filter((t) => !lineage.has(t.id))
  }
  return [...new Set(paths)].sort()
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
 * A thread's record comes with its running `thread_spawn` sub-agents as `agent` jobs (codexSubagentJobs, asked of the
 * app-server once the record is read, and only while its turn is open or it shows activity within SUBAGENT_QUIET_MS),
 * which a refresh lists and reads again from the children's own rollouts, so one that finished drops off the card. A
 * thread Orbit drives has no record read here: refreshJobs alone finds its children (jobsSessions says why).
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
    // 2: threads an agent started (a ChatGPT dot's tasks among them) are found; the rollout-scanning listing missed them.
    listingVersion: 2,
    list: (since) => listCodexSessions(deps.codex, since, env),
    // The app-server keeps whole seconds, so a cursor never takes the listing start's partial second.
    cursorCap: (listStart) => Math.floor(listStart / 1000) * 1000,
    folders: () => [codexSessionsDir(env)],
    // Only the index is watched: the rest of $CODEX_HOME (logs, databases) is written all the time.
    appTitles: { file: () => codexIndexPath(env), read: (from) => readCodexIndex(codexIndexPath(env), from) },
    archived: (refs) => listArchivedCodexIds(deps.codex, refs),
    readHistory: async (ref) => {
      const history = await deps.readHistory(ref)
      if (!history) return null
      // The app-server is asked only about a thread whose turn is open (one waiting on a long child writes nothing
      // meanwhile; the history read already checked the parent's own rollout for it: openElsewhere) or that was active
      // within SUBAGENT_QUIET_MS, the quiet a child is not counted past, so every old thread the scan reads costs no call.
      const last = history.lastActivityAt === null ? NaN : Date.parse(history.lastActivityAt)
      if (watchedLastTurn(history) !== 'in_progress' && !(Date.now() - last <= SUBAGENT_QUIET_MS)) return history
      const jobs = await codexSubagentJobs(deps.codex, ref)
      // A listing that failed says nothing of the children: the jobs stored from the last read stand (jobsUnread).
      if (jobs === null) return { ...history, jobsUnread: true }
      return jobs.length ? { ...history, jobs } : history
    },
    // The children are listed again, not only the jobs given: one spawned since the record was read shows too. A
    // listing that fails keeps the jobs given.
    refreshJobs: async (ref, jobs) => (await codexSubagentJobs(deps.codex, ref)) ?? [...jobs],
    recordPath: (ref) => findRollout(ref, env),
    subRecords: (own, ref) => listCodexSubRecords(deps.codex, own, ref),
    parseThread: parseCodexThread,
    open: (s) => ({
      url: codexThreadLink(s.nativeRef),
      resume: resumeCommand({ provider: 'codex' }, s.nativeRef),
    }),
  }
}
