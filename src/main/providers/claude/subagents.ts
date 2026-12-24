import { lstat, readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isRecord } from '../../../shared/guards'
import { pageOf } from '../../../shared/pages'
import { SUBAGENT_PAGE_ITEMS, subagentAtWork, type Subagent, type SubagentPage, type SubagentStatus } from '../../../shared/subagents'
import { firstLine, textLine } from '../../../shared/text'
import { isMissing } from '../../fsErrors'
import { parseJsonObject } from '../../jsonl'
import { parseClaudeSubagentThread } from '../../outside/thread/claude'
import { FOLD_CHUNK_BYTES, isoAt, readLinesFrom, readThreadRecord, type RecordLine } from '../../outside/thread/tail'
import { stoppableByKey } from '../../serial'
import { mapLimited } from '../../skills/common'
import { stoppedJob } from './background'
import { blocks, textOf, type Entry } from './entry'
import { latestStep, remember, subagentDirectory, subagentRecords, subagentsDir, SUBAGENT_ID_PART_RE } from './jobs'

/**
 * Read only, and only when asked for one session (never by the board's scan): a Claude session's subagents, running and
 * finished, and each one's conversation. A subagent's own transcript (`subagents/agent-<id>.jsonl`, a workflow's under
 * `subagents/workflows/<run>/`) is the record of what it did; its metadata beside it names it and says when it
 * finished; the session's transcript adds only how each one ended (its task notification). Nothing is written.
 */

/** A subagent's head is read this far: its first line holds when it started and, often, the prompt it was given. */
const HEAD_BYTES = 64 * 1024
/** How many sessions' and subagents' reads are kept; the oldest read is dropped first. */
const CACHE_MAX = 1000
/** How many subagents are read at once. */
const READ_LIMIT = 16
/** A task notification names a job and how it ended. */
const NOTE_RE = /<task-notification>([\s\S]*?)<\/task-notification>/g
const TASK_ID_RE = /<task-id>([\w-]+)<\/task-id>/
const STATUS_RE = /<status>([\w-]+)<\/status>/
/** Only lines holding one of these are parsed when the session's transcript is scanned for how its subagents ended. */
const NOTE_MARK = '<task-notification>'
const MARKS = [NOTE_MARK, '"runId"', '"TaskStop"', '"KillShell"', '"status":"completed"', '"forked"', '"resumedAgentId"', '"revivedAgentId"']
/** How a subagent the session resumed (SendMessage) stands until it ends again: at work, whatever ended it before. */
const RESUMED = 'resumed'

/** What a subagent's metadata file says, as far as the list uses it. */
interface Meta {
  description?: unknown
  agentType?: unknown
  finished?: unknown
  stoppedByUser?: unknown
  toolUseId?: unknown
  spawnDepth?: unknown
}

/**
 * Per session transcript: where its scan stopped, and how each subagent last ended as it says (a notification's status,
 * `completed` for a call's completed result, RESUMED once resumed since), by agent (task) id and by call id.
 */
interface EndScan {
  next: number
  size: number
  mtimeMs: number
  ino: number
  byTask: Map<string, string>
  byCall: Map<string, string>
  workflowTasks: Map<string, string>
}

/** A subagent's head: when it started, and the first line of its prompt (null when not looked for or not found). */
interface Head {
  startedAt: string | null
  prompt: string | null
  checkedPrompt: boolean
}

const heads = new Map<string, Head>()
const metas = new Map<string, { mtimeMs: number; meta: Meta | null }>()
const ends = new Map<string, EndScan>()
/** A scan of a session's transcript under way: reads asked for meanwhile join it rather than scan too. */
const scanning = stoppableByKey<string>()

/**
 * Every subagent the session whose transcript is at `transcriptPath` started, running or finished, newest started
 * first; [] when it has none. A subagent's status comes from its records
 * only (SubagentStatus): its metadata's `finished` or `stoppedByUser`, else how its session's transcript says it ended,
 * else at work while it or its session was written lately (subagentAtWork, the background jobs list's rule), else
 * unfinished.
 */
export async function readClaudeSubagents(transcriptPath: string, now = Date.now()): Promise<Subagent[]> {
  const records = await subagentRecords(transcriptPath)
  if (records.length === 0) return []
  const ending = await sessionEndings(transcriptPath)
  const sessionActiveAt = ending ? new Date(ending.mtimeMs).toISOString() : null
  const root = subagentsDir(transcriptPath)
  const read = await mapLimited(records, READ_LIMIT, (path) => readOne(path, root, ending, sessionActiveAt, now).catch(() => null))
  return read
    .filter((r): r is { agent: Subagent; startMs: number } => r !== null)
    .sort((a, b) => b.startMs - a.startMs)
    .map((r) => r.agent)
}

async function readOne(path: string, root: string, ending: EndScan | null, sessionActiveAt: string | null, now: number): Promise<{ agent: Subagent; startMs: number } | null> {
  const agentId = basename(path).replace(/^agent-/, '').replace(/\.jsonl$/, '')
  const folder = dirname(path)
  const workflowRunId = folder === root ? null : basename(folder)
  const [meta, activity] = await Promise.all([readMeta(path.replace(/\.jsonl$/, '.meta.json')), latestStep(path)])
  if (!activity) return null
  const description = textLine(meta?.description)
  const head = await readHead(path, description === null)
  const ended = (ending && (ending.byTask.get(agentId) ?? (typeof meta?.toolUseId === 'string' ? ending.byCall.get(meta.toolUseId) : undefined))) ?? null
  const workflowTask = workflowRunId && ending?.workflowTasks.get(workflowRunId)
  const outcome = workflowTask && ending?.byTask.get(workflowTask)
  const stopped = outcome === 'stopped' || outcome === 'killed' || outcome === 'failed'
  const status = statusOf(meta, ended ?? (stopped ? 'stopped' : null), activity.at, sessionActiveAt, now)
  const agent: Subagent = {
    id: workflowRunId ? `${workflowRunId}/${agentId}` : agentId,
    name: description ?? head.prompt ?? textLine(meta?.agentType) ?? 'Subagent',
    status,
    startedAt: head.startedAt,
    lastActiveAt: activity.at,
    step: status === 'working' && (activity.tool || activity.text) ? { tool: activity.tool, text: activity.text } : null,
    workflowRunId,
    depth: typeof meta?.spawnDepth === 'number' && meta.spawnDepth >= 1 ? meta.spawnDepth : 1,
  }
  return { agent, startMs: head.startedAt ? Date.parse(head.startedAt) : 0 }
}

function statusOf(meta: Meta | null, ended: string | null, lastActiveAt: string | null, sessionActiveAt: string | null, now: number): SubagentStatus {
  const atWork = () => (subagentAtWork(lastActiveAt, sessionActiveAt, now) ? 'working' : 'unfinished')
  // Resumed since it last ended: its metadata may still say how that run ended.
  if (ended === RESUMED) return atWork()
  if (meta?.finished === true) return 'finished'
  if (meta?.stoppedByUser === true) return 'stopped'
  if (ended === 'completed') return 'finished'
  // Ended without finishing: stopped by a person or its session, or failed.
  if (ended === 'killed' || ended === 'stopped' || ended === 'failed') return 'stopped'
  return ended ? 'unfinished' : atWork()
}

/** A subagent's metadata, read again only when its file changed (it gains `finished` when it ends); null when it has none. */
async function readMeta(path: string): Promise<Meta | null> {
  let mtimeMs: number
  try {
    const info = await lstat(path)
    if (!info.isFile()) return null
    mtimeMs = info.mtimeMs
  } catch {
    return null
  }
  const known = metas.get(path)
  if (known && known.mtimeMs === mtimeMs) return known.meta
  let meta: Meta | null = null
  try {
    meta = parseJsonObject<Meta>(await readFile(path, 'utf8'))
  } catch {
    // Unreadable now: a miss, read again next time.
  }
  remember(metas, path, { mtimeMs, meta }, CACHE_MAX)
  return meta
}

/**
 * When a subagent's transcript began (its first line's time) and, when `wantPrompt`, the first line of the prompt it
 * was given (its first user line's text), from its head. Kept once found, or once the head window is full without it
 * (a prompt longer than the window never will be); a head whose prompt is not written yet is read again next time.
 */
async function readHead(path: string, wantPrompt: boolean): Promise<Head> {
  const known = heads.get(path)
  if (known && (known.checkedPrompt || !wantPrompt)) return known
  const read = await readLinesFrom(path, 0, HEAD_BYTES)
  let startedAt: string | null = null
  let prompt: string | null = null
  for (const line of read?.lines ?? []) {
    const e = parseJsonObject<Entry>(line.text)
    if (!e) continue
    startedAt ??= isoAt(e.timestamp)
    if (!wantPrompt) break
    if (e.type === 'user' && !blocks(e.message?.content).some((b) => b.type === 'tool_result')) {
      prompt = textLine(firstLine(textOf(e.message?.content)) ?? '')
      break
    }
  }
  const head = { startedAt, prompt, checkedPrompt: wantPrompt }
  if (!wantPrompt ? startedAt !== null : prompt !== null || (read?.size ?? 0) >= HEAD_BYTES) remember(heads, path, head, CACHE_MAX)
  return head
}

/**
 * How the session's subagents ended, as its transcript says: each `<task-notification>` by task id (a background
 * agent's id) with its status, each completed Agent call result by its agent's id and its call id (a foreground agent's
 * `toolUseId`), and each resume by the resumed agent's id. Scanned once, FOLD_CHUNK_BYTES at a time, then only what was
 * written since; a replaced transcript is scanned again. Lines that hold none of MARKS are not parsed. Null when
 * the transcript is gone.
 */
function sessionEndings(path: string): Promise<EndScan | null> {
  return scanning.run(path, () => scanEndings(path))
}

async function scanEndings(path: string): Promise<EndScan | null> {
  const info = await regularFile(path)
  if (!info) return null
  const { ino, size, mtimeMs } = info
  const known = ends.get(path)
  if (known?.ino === ino && known.size === size && known.mtimeMs === mtimeMs) return known
  const append = known?.ino === ino && size > known.size
  const scan: EndScan = {
    next: append ? known.next : 0,
    size,
    mtimeMs,
    ino,
    byTask: new Map(append ? known.byTask : undefined),
    byCall: new Map(append ? known.byCall : undefined),
    workflowTasks: new Map(append ? known.workflowTasks : undefined),
  }
  for (let budget = FOLD_CHUNK_BYTES; scan.next < size; ) {
    const read = await readLinesFrom(path, scan.next, Math.min(budget, size - scan.next))
    if (!read || read.size < size) return null
    for (const line of read.lines) noteEnding(line, scan)
    scan.next = read.next
    if (read.lines.length === 0 && size <= scan.next + budget) break
    // Grow the window only when a single line crosses it.
    budget = read.lines.length === 0 ? budget * 2 : FOLD_CHUNK_BYTES
  }
  remember(ends, path, scan, CACHE_MAX)
  return scan
}

function noteEnding(line: RecordLine, scan: EndScan): void {
  if (!MARKS.some((m) => line.text.includes(m))) return
  const e = parseJsonObject<Entry & { toolUseResult?: unknown }>(line.text)
  if (!e || e.isSidechain) return
  if (e.type === 'assistant') {
    for (const block of blocks(e.message?.content)) {
      const id = stoppedJob(block)
      if (id) scan.byTask.set(id, 'stopped')
    }
  }
  // A task report may also be pasted into a normal prompt.
  const report = e.type === 'user' && (e.promptSource === 'system' || e.isMeta || (isRecord(e.origin) && e.origin['kind'] === 'task-notification'))
  if ((e.type === 'queue-operation' || report) && line.text.includes(NOTE_MARK)) {
    const text = e.type === 'queue-operation' && typeof e.content === 'string' ? e.content : textOf(e.message?.content)
    for (const [, body] of text.matchAll(NOTE_RE)) {
      const id = TASK_ID_RE.exec(body!)?.[1]
      const status = STATUS_RE.exec(body!)?.[1]
      if (id && status) scan.byTask.set(id, status)
    }
  }
  if (e.type !== 'user' || !isRecord(e.toolUseResult)) return
  const r = e.toolUseResult
  if (r['status'] === 'async_launched' && typeof r['runId'] === 'string' && typeof r['taskId'] === 'string') {
    scan.workflowTasks.set(r['runId'], r['taskId'])
  }
  const resumed = [r['resumedAgentId'], r['revivedAgentId']].find((v): v is string => typeof v === 'string')
  if (resumed) scan.byTask.set(resumed, RESUMED)
  // A foreground skill returns its answer with status "forked" and may never write a finished flag.
  const skillReturned = r['status'] === 'forked' && r['success'] === true && typeof r['result'] === 'string'
  if (r['status'] !== 'completed' && !skillReturned) return
  if (typeof r['agentId'] === 'string') scan.byTask.set(r['agentId'], 'completed')
  for (const b of blocks(e.message?.content)) if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') scan.byCall.set(b.tool_use_id, 'completed')
}

/** The transcript of subagent `id` (Subagent.id) of the session at `transcriptPath`; null when the id is not one. */
async function subagentPath(transcriptPath: string, id: string): Promise<string | null> {
  const parts = id.split('/')
  const agent = parts.pop()!
  if (parts.length > 1 || !/^[\w-]+$/.test(agent) || !parts.every((p) => SUBAGENT_ID_PART_RE.test(p))) return null
  const folder = await subagentDirectory(transcriptPath, parts[0])
  if (!folder) return null
  const path = join(folder, `agent-${agent}.jsonl`)
  return (await regularFile(path)) ? path : null
}

async function regularFile(path: string) {
  try {
    const info = await lstat(path)
    return info.isFile() ? info : null
  } catch (err) {
    if (isMissing(err)) return null
    throw err
  }
}

/**
 * A page of subagent `id`'s conversation, as thread items, oldest first: the newest SUBAGENT_PAGE_ITEMS for a null
 * cursor, else those before the item whose id is the cursor. Its transcript is read as a session's is (readThreadRecord:
 * once, then only what was written since). Null when it has no transcript (or the id is not a subagent's); an empty page
 * when the cursor is not in it (the conversation changed under it).
 */
export async function readClaudeSubagentPage(transcriptPath: string, id: string, cursor: string | null): Promise<SubagentPage | null> {
  const path = await subagentPath(transcriptPath, id)
  if (!path) return null
  const record = await readThreadRecord(path, parseClaudeSubagentThread)
  if (!record) return null
  return pageOf(record.thread.items, cursor, SUBAGENT_PAGE_ITEMS)
}
