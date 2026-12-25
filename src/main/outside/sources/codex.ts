import { delimiter, join } from 'node:path'
import { sessionRefKey } from '../../../shared/board'
import { parseFileLines } from '../../../shared/attachments'
import { startedIn } from '../../../shared/outside'
import { isPlainRef, resumeCommand } from '../../../shared/runs'
import { codexBinPath } from '../../providers/codex/binary'
import { codexHome } from '../../providers/codex/lockdown'
import { CODEX_CLIENT_NAME } from '../../providers/codex/adapter'
import { findRollout, rolloutFinder, rolloutThreadSource, rolloutTurnSpans, type RolloutTurnsRead } from '../../providers/codex/rollout'
import { isInside } from '../../paths'
import { isCompressedRecord } from '../thread/tail'
import { codexSubagentJobs, inLineage, listArchivedAndNot, readCodexSubagentPage, readCodexSubagents, SUBAGENT_QUIET_MS } from '../../providers/codex/subagents'
import type { BackgroundSpan, ProviderHistory } from '../../providers/types'
import type { Thread } from '../../providers/codex/protocol/v2/Thread'
import type { ThreadListParams } from '../../providers/codex/protocol/v2/ThreadListParams'
import type { ThreadListResponse } from '../../providers/codex/protocol/v2/ThreadListResponse'
import type { ThreadSourceKind } from '../../providers/codex/protocol/v2/ThreadSourceKind'
import { codexIndexPath, readCodexIndex } from '../codexIndex'
import { watchedLastTurn } from '../observe'
import { parseCodexThread } from '../thread/codex'
import { recordOnDisk } from './records'
import type { OutsideSession, SessionSource } from './types'
import { nonEmpty } from './util'
import { mapLimited } from '../../skills/common'
import { DOT_PARENT_REF, DOT_THREAD_SOURCE } from '../../../shared/dot'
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
 * cursor's own second is listed again (the store folds the repeat) rather than missed. A thread a ChatGPT dot created
 * names the dot as its parent (madeByDot); `looks` keeps what the rollouts said of it, by thread id, so the listings of
 * one source read each rollout once it has said, a thread with no rollout is walked for once per DOT_ROLLOUT_MISS_MS
 * (by `now`), and one listing walks the rollout folders at most once (rolloutFinder).
 */
export async function listCodexSessions(
  codex: CodexCaller,
  since: number,
  env: NodeJS.ProcessEnv = process.env,
  looks: RolloutLooks = newLooks(),
  now: () => number = Date.now,
  find = rolloutFinder(env),
): Promise<OutsideSession[]> {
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
    const older = page.findIndex((t) => t.updatedAt < sinceSec)
    const listed = (older === -1 ? page : page.slice(0, older)).filter((t) => !t.ephemeral && t.preview.trim())
    const at = now()
    const byDot = await mapLimited(listed, ROLLOUT_READS, (t) => madeByDot(t, find, looks, at, codexHome(env)))
    listed.forEach((t, i) => {
      const kind = sourceKind(t.source)
      sessions.push({
        provider: 'codex',
        nativeRef: t.id,
        folder: t.cwd || null,
        title: nonEmpty(t.name),
        firstMessage: previewMessage(t.preview),
        lastActivityAt: t.updatedAt * 1000,
        startedAt: t.createdAt * 1000,
        startedIn: t.originator === 'codex-tui' ? 'terminal' : startedIn('codex', undefined, kind),
        excluded: exclusion(t, kind),
        parentRef: byDot[i] ? DOT_PARENT_REF : t.parentThreadId,
      })
    })
    if (older !== -1) return sessions
  }
  return sessions
}

/** The originator the ChatGPT app records on threads it starts, a dot's local tasks among them. */
const CHATGPT_APP_ORIGINATOR = 'Codex Desktop'

/** How many of a listing page's rollouts are found and read for their thread source at once. */
const ROLLOUT_READS = 4

/** How long a look that found no rollout for a ChatGPT-app thread stands before the folders are walked for it again. */
export const DOT_ROLLOUT_MISS_MS = 10 * 60_000

/**
 * What the rollouts said of ChatGPT-app threads' sources, kept across one source's listings (madeByDot): the decided
 * answers (`sources`, null: names none or can never be told), where an undecided thread's rollout was found (`paths`),
 * and when a look found none (`missed`).
 */
export interface RolloutLooks {
  sources: Map<string, string | null>
  paths: Map<string, string>
  missed: Map<string, number>
}

const newLooks = (): RolloutLooks => ({ sources: new Map(), paths: new Map(), missed: new Map() })

/**
 * Whether a ChatGPT dot created the thread on this Mac (thread source cloud_threads.create). thread/list leaves
 * threadSource out (thread/read has it), so for a thread the ChatGPT app started it is read from the rollout's first
 * line, its session_meta (rolloutThreadSource), at the rollout rolloutOf finds. A thread's source never changes, so a
 * decided answer is kept in `looks.sources` (null: names none, or can never be told, as a first line past the read
 * limit) and the rollout is not looked for again: a source read from a first line, or a compressed rollout (a finished
 * thread's, which would have to be decompressed), kept as not a dot's. A thread whose first line did not read (not yet
 * whole) is read again by the next listing where it was found; one with no rollout yet is looked for again once
 * DOT_ROLLOUT_MISS_MS passed since a look found none (`now`). Any other thread is not a dot's.
 */
async function madeByDot(t: Thread, find: (threadId: string) => Promise<string | null>, looks: RolloutLooks, now: number, home: string): Promise<boolean> {
  if (t.threadSource === DOT_THREAD_SOURCE) return true
  if (t.threadSource || t.originator !== CHATGPT_APP_ORIGINATOR) return false
  const { sources } = looks
  if (!sources.has(t.id)) {
    const path = await rolloutOf(t, find, looks, now, home)
    const source = !path ? undefined : isCompressedRecord(path) ? null : await rolloutThreadSource(path)
    if (source !== undefined) {
      sources.set(t.id, source)
      looks.paths.delete(t.id)
    }
  }
  return sources.get(t.id) === DOT_THREAD_SOURCE
}

/**
 * Where an undecided thread's rollout is: the path the listing names, or the one found for it before, while either is on
 * disk (plain or compressed beside it: recordOnDisk); else the one `find` finds, unless a look found none within
 * DOT_ROLLOUT_MISS_MS, so a thread with no rollout costs one walk of the folders per DOT_ROLLOUT_MISS_MS, not one per
 * listing. What it finds is kept until the thread is decided.
 */
async function rolloutOf(t: Thread, find: (threadId: string) => Promise<string | null>, looks: RolloutLooks, now: number, home: string): Promise<string | null> {
  for (const known of [t.path, looks.paths.get(t.id)]) {
    if (!known || !isInside(home, known)) continue
    const onDisk = await recordOnDisk(known)
    if (onDisk.size !== null) return onDisk.path
  }
  const missedAt = looks.missed.get(t.id)
  if (missedAt !== undefined && now - missedAt < DOT_ROLLOUT_MISS_MS) return null
  const path = await find(t.id)
  if (path) {
    looks.missed.delete(t.id)
    looks.paths.set(t.id, path)
  } else looks.missed.set(t.id, now)
  return path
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
export async function listCodexSubRecords(codex: CodexCaller, recordPath: string, nativeRef: string, workers?: Map<string, string>): Promise<string[]> {
  const params = {
    limit: CODEX_PAGE_SIZE, sortKey: 'created_at', sortDirection: 'asc', sourceKinds: SUBAGENT_CODEX_SOURCES,
    ancestorThreadId: nativeRef, modelProviders: [],
  } satisfies Omit<ThreadListParams, 'cursor' | 'archived'>
  const paths: string[] = []
  for (const thread of inLineage(await listArchivedAndNot(codex, params), nativeRef)) {
    if (thread.path && thread.path !== recordPath) {
      paths.push(thread.path)
      workers?.set(thread.path, sessionRefKey('codex', thread.id))
    }
  }
  return [...new Set(paths)].sort()
}

/** The most sub-agent rollouts whose turns codexSubagentSpans keeps, newest read last; past it the oldest is dropped. */
const SPAN_CACHE_MAX = 512

/**
 * Each sub-agent rollout's turns as last read, by its listed path, with the write time and size they were read at and
 * where that read stopped (RolloutTurnsRead), which the next read of the same rollout goes on from.
 */
const spanCache = new Map<string, { mtimeMs: number; size: number; spans: BackgroundSpan[]; read: RolloutTurnsRead }>()

/**
 * Read only: the turns of the sub-agent threads Codex session `nativeRef` spawned (listCodexSubRecords, found on disk by
 * recordOnDisk), as the agent hours count its background work: each plain rollout written since `since` (epoch ms),
 * read (rolloutTurnSpans) only when its write time or size moved since the last read, and then only what Codex appended
 * since (from the start again should it have shrunk), a few at a time. A rollout
 * Codex compressed (only once its thread finished) is never streamed, which can take GBs: it gives the turns read while
 * it was plain, or none. A sub-agent listing that fails throws: the hours scan reads the session again later rather
 * than mark it read without its background work. Empty when the session has no rollout.
 */
export async function codexSubagentSpans(
  codex: CodexCaller,
  nativeRef: string,
  since: number,
  env: NodeJS.ProcessEnv = process.env,
  gap?: () => void,
): Promise<BackgroundSpan[]> {
  const own = await findRollout(nativeRef, env)
  if (!own) {
    gap?.()
    return []
  }
  const workers = new Map<string, string>()
  const listed = await listCodexSubRecords(codex, own, nativeRef, workers)
  const read = await mapLimited(listed, 4, async (path) => {
    const cached = spanCache.get(path)
    const found = await recordOnDisk(path)
    if (found.mtimeMs !== null && found.mtimeMs < since) return []
    if (isCompressedRecord(found.path) || found.mtimeMs === null || found.size === null) {
      if (!cached) gap?.()
      return cached?.spans ?? []
    }
    if (cached?.mtimeMs === found.mtimeMs && cached.size === found.size) return cached.spans
    const result = await rolloutTurnSpans(found.path, found.mtimeMs, cached && found.size >= cached.size ? cached.read : undefined)
    spanCache.delete(path)
    if (!result) {
      gap?.()
      return []
    }
    spanCache.set(path, { mtimeMs: found.mtimeMs, size: found.size, ...result })
    if (spanCache.size > SPAN_CACHE_MAX) spanCache.delete(spanCache.keys().next().value!)
    return result.spans
  })
  return read.flatMap((spans, i) => spans.map((s) => ({ ...s, worker: workers.get(listed[i]!) })))
}

/** At most this many thread ids per archived check (thread/list's includedThreadIds limit). */
export const CODEX_ARCHIVED_CHECK = 100

/** Read-only: which of these Codex threads (at most CODEX_ARCHIVED_CHECK) are archived, in one thread/list call. */
export async function listArchivedCodexIds(codex: CodexCaller, ids: string[]): Promise<Set<string>> {
  const asked = ids.slice(0, CODEX_ARCHIVED_CHECK)
  if (!asked.length) return new Set()
  const params: ThreadListParams = { archived: true, includedThreadIds: asked, limit: asked.length, modelProviders: [] }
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
  readHistory: (nativeRef: string, through?: string | number) => Promise<ProviderHistory | null>
  readLatestTurn?: SessionSource['readLatestTurn']
  env?: NodeJS.ProcessEnv
  /** The clock a look that found no rollout is timed by (DOT_ROLLOUT_MISS_MS), for tests. */
  now?: () => number
}): SessionSource {
  // Paths are read from `env` when used, never when built: the launch builds this before the terminal's environment
  // (CODEX_HOME) is in.
  const env = deps.env ?? process.env
  // What the rollouts said of each thread's source, by thread id, for every listing of this source (madeByDot).
  let looks = newLooks()
  let looksHome: string | undefined
  return {
    provider: 'codex',
    // 2: threads an agent started (a ChatGPT dot's tasks among them) are found; the rollout-scanning listing missed them.
    listingVersion: 3,
    list: (since, { recordLookup }) => {
      const home = codexHome(env)
      if (looksHome !== home) {
        looksHome = home
        looks = newLooks()
      }
      return listCodexSessions(deps.codex, since, env, looks, deps.now, recordLookup?.find)
    },
    // The app-server keeps whole seconds, so a cursor never takes the listing start's partial second.
    cursorCap: (listStart) => Math.floor(listStart / 1000) * 1000,
    folders: () => [codexSessionsDir(env)],
    // Only the index is watched: the rest of $CODEX_HOME (logs, databases) is written all the time.
    appTitles: { file: () => codexIndexPath(env), read: (from) => readCodexIndex(codexIndexPath(env), from) },
    archiveBatchSize: CODEX_ARCHIVED_CHECK,
    archived: (refs) => listArchivedCodexIds(deps.codex, refs),
    readHistory: async (ref, through) => {
      const history = await deps.readHistory(ref, through)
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
    readLatestTurn: deps.readLatestTurn ?? (async () => null),
    // The children are listed again, not only the jobs given: one spawned since the record was read shows too. A
    // listing that fails keeps the jobs given.
    refreshJobs: async (ref, jobs) => (await codexSubagentJobs(deps.codex, ref)) ?? [...jobs],
    recordPath: (ref) => findRollout(ref, env),
    recordLookup: () => ({ find: rolloutFinder(env, { reusePlain: true }), root: () => codexHome(env) }),
    subRecords: (own, ref) => listCodexSubRecords(deps.codex, own, ref),
    subagents: (ref, now) => readCodexSubagents(deps.codex, ref, async () => {
      const own = await findRollout(ref, env)
      const at = own ? (await recordOnDisk(own)).mtimeMs : null
      return at === null ? null : new Date(at).toISOString()
    }, now),
    subagentPage: (ref, id, cursor) => readCodexSubagentPage(deps.codex, ref, id, cursor),
    parseThread: parseCodexThread,
    open: (s) => ({
      url: codexThreadLink(s.nativeRef),
      resume: resumeCommand({ provider: 'codex' }, s.nativeRef, codexBinPath(env)),
    }),
  }
}
